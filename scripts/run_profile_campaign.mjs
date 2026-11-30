import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { planProfileDiscovery, runProfileDiscovery } from './lib/profile_discovery.mjs';
import { reviewDiscoveredProfiles } from './lib/automatic_identity_review.mjs';
import {
  beginCampaignRun,
  recordProfileObservation,
  recordSourceBinding,
  completeCampaignRun
} from './lib/campaign_persistence.mjs';
import { readScopedChargeSnapshot } from './lib/read_scoped_charge_snapshot.mjs';
import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

function parseArgs(args) {
  const allowed = new Set([
    '--output', '--state', '--max-companies', '--max-requests',
    '--max-run-ms', '--expires-at', '--after-company',
    '--approved-manifest-hash', '--apply'
  ]);

  const values = new Map();

  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];

    if (!allowed.has(key) || values.has(key)) {
      throw new Error('INVALID_CAMPAIGN_ARGUMENTS');
    }

    if (key === '--apply') {
      values.set(key, true);
      continue;
    }

    const value = args[++i];

    if (!value || value.startsWith('--')) {
      throw new Error('INVALID_CAMPAIGN_ARGUMENTS');
    }

    values.set(key, value);
  }

  const required = [
    '--output', '--state', '--max-companies', '--max-requests',
    '--max-run-ms', '--expires-at'
  ];

  for (const key of required) {
    if (!values.has(key)) {
      throw new Error('CAMPAIGN_ARGUMENT_REQUIRED');
    }
  }

  const integer = (name, maximum) => {
    const value = values.get(name);

    if (!/^[1-9][0-9]*$/.test(value)) {
      throw new Error('INVALID_CAMPAIGN_BUDGET');
    }

    const parsed = Number(value);

    if (maximum && parsed > maximum) {
      throw new Error('CAMPAIGN_BUDGET_EXCEEDED');
    }

    return parsed;
  };

  return {
    output: values.get('--output'),
    state: values.get('--state'),
    maxCompanies: integer('--max-companies', 100),
    maxRequests: integer('--max-requests', 100),
    maxRunMs: integer('--max-run-ms', 1800000),
    expiresAt: values.get('--expires-at'),
    afterCompany: values.get('--after-company') ?? '',
    approvedManifestHash: values.get('--approved-manifest-hash'),
    apply: values.has('--apply')
  };
}

async function readState(path) {
  try {
    const fs = await import('node:fs/promises');
    return JSON.parse(await fs.readFile(path, 'utf8'));
  } catch {
    return {
      version: 2,
      campaign: 'ccod_profile_collection_v1',
      completedCompanies: [],
      failedCompanies: [],
      requestsUsed: 0,
      lastCompletedCompany: '',
      status: 'not_started'
    };
  }
}

async function writeState(path, state) {
  const fs = await import('node:fs/promises');
  const temporary = `${path}.tmp`;

  await fs.writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fs.rename(temporary, path);
}

function createScopeHash(snapshot, options) {
  return createHash('sha256')
    .update(JSON.stringify({
      campaign: 'ccod_profile_collection_v1',
      snapshotVersion: snapshot.version,
      sourceReceipt: snapshot.sourceReceipt,
      expiresAt: options.expiresAt,
    }))
    .digest('hex');
}

async function createWriterClient(env) {
  const { Client } = await import('pg');

  if (!env.CCOD_CAMPAIGN_WRITER_PASSWORD) {
    throw new Error('CCOD_CAMPAIGN_WRITER_PASSWORD is not configured');
  }

  return new Client({
    host: 'ep-divine-mud-za5xlaae.c-2.eu-west-2.aws.neon.tech',
    port: 5432,
    database: 'neondb',
    user: 'neondb_owner',
    password: env.CCOD_CAMPAIGN_WRITER_PASSWORD,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000
  });
}

export async function runProfileCampaign(args, env = process.env) {
  const options = parseArgs(args);
  const output = await open(options.output, 'wx', 0o600);

  let writer;
  let state;

  try {
    state = await readState(options.state);

    const { default: pg } = await import('pg');
    const reader = new pg.Pool({
      connectionString: env.CCOD_TEST_DATABASE_URL,
      ssl: { rejectUnauthorized: true },
      max: 1,
      connectionTimeoutMillis: 10000,
      statement_timeout: 15000
    });

    const snapshot = await readScopedChargeSnapshot(reader);
    const scopeHash = createScopeHash(snapshot, options);

    const plan = planProfileDiscovery(snapshot, {
      ...options,
      campaignScopeHash: scopeHash
    });

    if (!options.apply) {
      const preview = await runProfileDiscovery(plan);

      await output.writeFile(JSON.stringify({
        mode: 'campaign_preview',
        campaignScopeHash: scopeHash,
        plan,
        preview,
        state
      }, null, 2));

      await reader.end();

      return {
        mode: 'campaign_preview',
        campaignScopeHash: scopeHash,
        selectedCompanies: plan.entries.length,
        fetchesPlanned: preview.fetchesPlanned,
        moreCandidates: plan.moreCandidates,
        executed: false,
        approvalsWritten: 0,
        scansScheduled: 0,
        publishedToSearch: false
      };
    }

    if (!options.approvedManifestHash) {
      throw new Error('CAMPAIGN_MANIFEST_HASH_REQUIRED');
    }

    if (scopeHash !== options.approvedManifestHash) {
      throw new Error(`CAMPAIGN_MANIFEST_HASH_MISMATCH: expected=${scopeHash}`);
    }

    writer = await createWriterClient(env);
    await writer.connect();

    const run = await beginCampaignRun(writer, {
      campaignScopeHash: scopeHash,
      targetDatabase: 'neondb',
      batchSize: options.maxCompanies,
      maxRequests: options.maxRequests
    });

    const discovery = await runProfileDiscovery(plan, {
      apply: true,
      approvedManifestHash: scopeHash,
      apiKey: env.COMPANIES_HOUSE_API_KEY
    });

    for (const entry of plan.entries ?? []) {
      for (const source of entry.sources ?? []) {
        const [titleNumber, proprietorPosition] = JSON.parse(source.key);

        await recordSourceBinding(writer, {
          runId: run.id,
          companyNumber: entry.companyNumber,
          titleNumber,
          proprietorPosition: Number(proprietorPosition),
          sourceBinding: {
            sourceKey: source.key,
            sourceHash: source.hash
          },
          sourceHash: source.hash
        });
      }
    }

    for (const observation of discovery.observations) {
      await recordProfileObservation(writer, {
        runId: run.id,
        companyNumber: observation.companyNumber,
        observationStatus: observation.status,
        profile: observation.profile ?? null,
        companyName: observation.profile?.company_name ?? null,
        companyStatus: observation.profile?.company_status ?? null,
        companyType: observation.profile?.type ?? null,
        origin: observation.origin ?? 'api',
        diagnostic: observation.diagnostic ?? null
      });
    }

    const runStatus = discovery.status === 'complete' || discovery.status === 'completed'
      ? 'completed'
      : discovery.status === 'stopped'
        ? 'stopped'
        : 'failed';

    await completeCampaignRun(writer, {
      runId: run.id,
      status: runStatus
    });

    state.status = discovery.status;
    state.requestsUsed += discovery.requestsUsed;
    state.lastCompletedCompany = discovery.resumeAfterCompany;

    for (const observation of discovery.observations) {
      if (observation.status === 'profile_observed' || observation.status === 'not_found') {
        state.completedCompanies.push(observation.companyNumber);
      } else {
        state.failedCompanies.push({
          companyNumber: observation.companyNumber,
          diagnostic: observation.diagnostic
        });
      }
    }

    await writeState(options.state, state);

    const current = await readScopedChargeSnapshot(reader);
    const review = reviewDiscoveredProfiles(plan, discovery, current, {
      asOf: new Date().toISOString()
    });

    await output.writeFile(JSON.stringify({
      mode: 'campaign_shadow',
      campaignScopeHash: scopeHash,
      plan,
      discovery,
      review,
      state
    }, null, 2));

    await reader.end();

    return {
      mode: 'campaign_shadow',
      campaignScopeHash: scopeHash,
      runId: run.id,
      status: discovery.status,
      requestsUsed: discovery.requestsUsed,
      resumeAfterCompany: discovery.resumeAfterCompany,
      pending: discovery.pending,
      completedCompanies: state.completedCompanies.length,
      failedCompanies: state.failedCompanies.length,
      summary: review.summary,
      approvalsWritten: 0,
      scansScheduled: 0,
      publishedToSearch: false
    };
  } catch (error) {
    console.error('CAMPAIGN_DEBUG_ERROR', error);
    try {
      await output.writeFile(JSON.stringify({
        error: 'CAMPAIGN_FAILED',
        message: error?.message,
        note: 'No automatic retry. Inspect the campaign state before resuming.'
      }, null, 2));
    } catch {}

    throw error;
  } finally {
    await output.close();

    if (writer) {
      await writer.end().catch(() => {});
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runProfileCampaign(process.argv.slice(2))
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));

      if (result.status === 'stopped') {
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error(JSON.stringify({
        error: 'CAMPAIGN_FAILED',
        message: error?.message
      }, null, 2));
      process.exitCode = 1;
    });
}
