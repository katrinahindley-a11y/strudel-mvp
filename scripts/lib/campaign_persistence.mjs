import { createHash } from 'node:crypto';

function normalizeCompanyNumber(value) {
  return String(value ?? '').trim().toUpperCase();
}

function assertCompanyNumber(value) {
  const companyNumber = normalizeCompanyNumber(value);

  if (!/^[0-9]{8}$|^[A-Z]{2}[0-9]{6}$/.test(companyNumber)) {
    throw new Error('INVALID_COMPANY_NUMBER');
  }

  return companyNumber;
}

function assertTitleNumber(value) {
  const titleNumber = String(value ?? '').trim().toUpperCase();

  if (!/^[A-Z0-9]{5,12}$/.test(titleNumber)) {
    throw new Error('INVALID_TITLE_NUMBER');
  }

  return titleNumber;
}

function assertProprietorPosition(value) {
  const position = Number(value);

  if (!Number.isInteger(position) || position < 1 || position > 4) {
    throw new Error('INVALID_PROPRIETOR_POSITION');
  }

  return position;
}

function createSourceHash(sourceBinding) {
  return createHash('sha256')
    .update(JSON.stringify(sourceBinding))
    .digest('hex');
}

export async function beginCampaignRun(client, options) {
  const campaignScopeHash = String(options.campaignScopeHash ?? '').trim();

  if (!/^[a-f0-9]{64}$/i.test(campaignScopeHash)) {
    throw new Error('INVALID_CAMPAIGN_SCOPE_HASH');
  }

  const result = await client.query(
    `INSERT INTO ccod_campaign.profile_runs
       (campaign_scope_hash, target_database, batch_size, max_requests, status)
     VALUES ($1, $2, $3, $4, 'running')
     ON CONFLICT (campaign_scope_hash)
     DO UPDATE SET
       status = CASE
         WHEN ccod_campaign.profile_runs.status IN ('completed', 'failed')
           THEN ccod_campaign.profile_runs.status
         ELSE 'running'
       END,
       updated_at = now()
     RETURNING id, status`,
    [
      campaignScopeHash,
      options.targetDatabase,
      options.batchSize,
      options.maxRequests
    ]
  );

  return result.rows[0];
}

export async function recordProfileObservation(client, options) {
  const companyNumber = assertCompanyNumber(options.companyNumber);
  const observationStatus = options.observationStatus;

  if (!['profile_observed', 'not_found', 'lookup_failed'].includes(observationStatus)) {
    throw new Error('INVALID_OBSERVATION_STATUS');
  }

  const origin = options.origin;

  if (!['api', 'cached'].includes(origin)) {
    throw new Error('INVALID_OBSERVATION_ORIGIN');
  }

  const result = await client.query(
    `INSERT INTO ccod_campaign.profile_observations
       (run_id, company_number, observation_status, profile, company_name,
        company_status, company_type, observed_at, origin, diagnostic)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9)
     ON CONFLICT (run_id, company_number)
     DO UPDATE SET
       observation_status = EXCLUDED.observation_status,
       profile = EXCLUDED.profile,
       company_name = EXCLUDED.company_name,
       company_status = EXCLUDED.company_status,
       company_type = EXCLUDED.company_type,
       observed_at = now(),
       origin = EXCLUDED.origin,
       diagnostic = EXCLUDED.diagnostic
     RETURNING id`,
    [
      options.runId,
      companyNumber,
      observationStatus,
      options.profile ? JSON.stringify(options.profile) : null,
      options.companyName ?? null,
      options.companyStatus ?? null,
      options.companyType ?? null,
      origin,
      options.diagnostic ?? null
    ]
  );

  return result.rows[0];
}

export async function recordSourceBinding(client, options) {
  const companyNumber = assertCompanyNumber(options.companyNumber);
  const titleNumber = assertTitleNumber(options.titleNumber);
  const proprietorPosition = assertProprietorPosition(options.proprietorPosition);

  if (!options.sourceBinding || typeof options.sourceBinding !== 'object') {
    throw new Error('INVALID_SOURCE_BINDING');
  }

  const sourceHash = options.sourceHash ?? createSourceHash(options.sourceBinding);

  const result = await client.query(
    `INSERT INTO ccod_campaign.profile_source_bindings
       (run_id, company_number, title_number, proprietor_position,
        source_binding, source_hash)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (run_id, company_number, title_number, proprietor_position)
     DO UPDATE SET
       source_binding = EXCLUDED.source_binding,
       source_hash = EXCLUDED.source_hash
     RETURNING id`,
    [
      options.runId,
      companyNumber,
      titleNumber,
      proprietorPosition,
      JSON.stringify(options.sourceBinding),
      sourceHash
    ]
  );

  return result.rows[0];
}

export async function completeCampaignRun(client, options) {
  const status = options.status;

  if (!['completed', 'stopped', 'failed'].includes(status)) {
    throw new Error('INVALID_RUN_COMPLETION_STATUS');
  }

  const result = await client.query(
    `UPDATE ccod_campaign.profile_runs
     SET status = $2,
         completed_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING id, status`,
    [options.runId, status]
  );

  if (result.rowCount !== 1) {
    throw new Error('CAMPAIGN_RUN_NOT_FOUND');
  }

  return result.rows[0];
}
