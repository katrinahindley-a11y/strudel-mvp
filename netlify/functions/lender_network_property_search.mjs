import { db } from '../lib/property_preview_services.mjs';

const ALLOWED_HOSTS = new Set([
  'strudelproperty.netlify.app',
  'deploy-preview-5--strudelproperty.netlify.app',
  'deploy-preview-10--strudelproperty.netlify.app'
]);

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

export default async request => {
  const url = new URL(request.url);

  if (!ALLOWED_HOSTS.has(url.hostname)) {
    return reply({ error: 'Lender network search is not enabled on this hostname.' }, 404);
  }

  if (request.method !== 'GET') {
    return reply({ error: 'GET required' }, 405);
  }

  const lender = (url.searchParams.get('lender') || '').trim();
  const status = (url.searchParams.get('status') || 'all').trim();
  const tenure = (url.searchParams.get('tenure') || '').trim();
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const pageSize = Math.min(50, Math.max(1, Number.parseInt(url.searchParams.get('page_size') || '20', 10) || 20));

  if (lender.length < 2) {
    return reply({ error: 'Enter a lender name of at least two characters.' }, 400);
  }

  if (!['all', 'outstanding', 'satisfied'].includes(status)) {
    return reply({ error: 'Invalid charge status.' }, 400);
  }

  try {
    const result = await db().query(`
      WITH network AS (
        SELECT
          m.lender_slug,
          m.related_company_number,
          m.related_company_name,
          m.connected_officers,
          m.holder_name,
          m.is_agent_or_trustee,
          COALESCE(m.charge_status, '') AS charge_status,
          m.created_on,
          m.satisfied_on
        FROM lender_graph.lender_network_matches m
        WHERE (
          lower(m.lender_slug) = lower($1)
          OR strpos(lower(COALESCE(m.holder_name, '')), lower($1)) > 0
        )
        AND ($2 = 'all' OR COALESCE(m.charge_status, '') = $2)
      ),
      title_matches AS (
        SELECT DISTINCT
          m.related_company_number,
          m.related_company_name,
          pp.title_number
        FROM network m
        JOIN public.property_proprietors pp
          ON pp.company_number_candidate = m.related_company_number
        JOIN public.property_titles t
          ON t.title_number = pp.title_number
        WHERE t.source_dataset = 'CCOD'
          AND t.price_paid > 5000000
          AND ($3 = '' OR t.tenure = $3)
          AND EXISTS (
            SELECT 1
            FROM ccod_import.refresh_membership rm
            WHERE rm.title_number = t.title_number
              AND rm.managed_high_value = true
              AND rm.active = true
          )
      ),
      grouped AS (
        SELECT
          tm.title_number,
          jsonb_agg(
            jsonb_build_object(
              'lender_slug', n.lender_slug,
              'holder_name', n.holder_name,
              'is_agent_or_trustee', n.is_agent_or_trustee,
              'connected_officers', n.connected_officers,
              'related_company_number', n.related_company_number,
              'related_company_name', n.related_company_name,
              'charge_status', n.charge_status,
              'created_on', n.created_on,
              'satisfied_on', n.satisfied_on
            )
            ORDER BY n.holder_name, n.lender_slug
          ) AS matched_network_charges
        FROM title_matches tm
        JOIN network n
          ON n.related_company_number = tm.related_company_number
        GROUP BY tm.title_number
      ),
      paged AS (
        SELECT
          t.*,
          g.matched_network_charges,
          COALESCE(
            (
              SELECT jsonb_agg(
                jsonb_build_object(
                  'position', p.proprietor_position,
                  'name', p.proprietor_name,
                  'registration_number_raw', p.registration_number_raw,
                  'company_number_candidate', p.company_number_candidate,
                  'category', p.proprietorship_category,
                  'matched_company_id', p.matched_company_id,
                  'company_match_status', p.company_match_status
                )
                ORDER BY p.proprietor_position
              )
              FROM public.property_proprietors p
              WHERE p.title_number = t.title_number
            ),
            '[]'::jsonb
          ) AS proprietors
        FROM grouped g
        JOIN public.property_titles t
          ON t.title_number = g.title_number
        WHERE ($3 = '' OR t.tenure = $3)
        ORDER BY t.property_address NULLS LAST, t.title_number
        LIMIT $4 OFFSET $5
      )
      SELECT
        (SELECT COUNT(*) FROM grouped)::integer AS total_results,
        (SELECT COUNT(*) FROM network)::integer AS network_match_count,
        (SELECT COUNT(DISTINCT related_company_number) FROM network)::integer AS matched_company_count,
        COALESCE(
          (
            SELECT jsonb_agg(to_jsonb(paged) ORDER BY property_address NULLS LAST, title_number)
            FROM paged
          ),
          '[]'::jsonb
        ) AS items
    `, [lender, status, tenure, pageSize, (page - 1) * pageSize]);

    const row = result.rows[0] || {};
    const items = (row.items || []).map(item => ({
      ...item,
      association_type: 'Lender-network company association; unreviewed'
    }));

    const totalResults = row.total_results || 0;
    const networkMatchCount = row.network_match_count || 0;
    const matchedCompanyCount = row.matched_company_count || 0;

    let emptyMessage = `No lender-network matches were found for “${lender}” with the selected filters.`;

    if (totalResults === 0 && networkMatchCount > 0) {
      emptyMessage = `${networkMatchCount.toLocaleString('en-GB')} lender-network match${networkMatchCount === 1 ? '' : 'es'} across ${matchedCompanyCount.toLocaleString('en-GB')} compan${matchedCompanyCount === 1 ? 'y' : 'ies'} were found for “${lender}”, but none currently link to a qualifying £5m-plus property title.`;
    }

    return reply({
      mode: 'lender_network',
      lender,
      status,
      page,
      page_size: pageSize,
      total_results: totalResults,
      total_pages: Math.ceil(totalResults / pageSize),
      network_match_count: networkMatchCount,
      matched_company_count: matchedCompanyCount,
      empty_message: emptyMessage,
      items,
      coverage: 'Pilot lender-network matches only. Results come from officer-network seeds and stored Companies House charges; they are not a complete lender portfolio.',
      note: 'Property links use company-number candidates and are company-level associations. They do not prove that a charge is secured against a particular Land Registry title. Recorded price paid above £5 million is not current valuation. No match does not prove a property is uncharged.'
    });
  } catch (error) {
    console.error('Lender network property search failed', error?.name || 'Error');
    return reply({ error: 'Unable to search lender-network property records. Please retry; if the issue persists, check the function logs.' }, 503);
  }
};
