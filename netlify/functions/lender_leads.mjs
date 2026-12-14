import { db } from '../lib/property_preview_services.mjs';

const ALLOWED_HOSTS = new Set([
  'strudelproperty.netlify.app',
  'deploy-preview-5--strudelproperty.netlify.app',
  'deploy-preview-10--strudelproperty.netlify.app'
]);

const SORTS = {
  score: 'score DESC, total_price_paid DESC',
  charges: 'live_charges DESC, score DESC',
  lenders: 'lender_count DESC, score DESC',
  value: 'total_price_paid DESC, score DESC',
  recent: 'latest_charge DESC NULLS LAST, score DESC'
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

export default async request => {
  const url = new URL(request.url);

  if (!ALLOWED_HOSTS.has(url.hostname)) return reply({ error: 'Lender leads are not enabled on this hostname.' }, 404);
  if (request.method !== 'GET') return reply({ error: 'GET required' }, 405);

  const query = (url.searchParams.get('q') || '').trim();
  const sortKey = (url.searchParams.get('sort') || 'score').trim();
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('page_size') || '50', 10) || 50));

  if (query.length > 100) return reply({ error: 'Search term is too long.' }, 400);

  const order = SORTS[sortKey] || SORTS.score;

  try {
    const result = await db().query(`
      WITH live AS (
        SELECT related_company_number AS company_number, related_company_name AS company_name,
               lender_slug, regexp_replace(holder_name, ' (as|acting as) .*$', '', 'i') AS holder_clean, created_on
        FROM lender_graph.lender_network_charges
        WHERE satisfied_on IS NULL
          AND related_company_name NOT ILIKE '%' || replace(lender_slug, '_', ' ') || '%'
      ), dedup AS (
        SELECT DISTINCT ON (company_number, created_on, holder_clean)
               company_number, company_name, lender_slug, created_on
        FROM live ORDER BY company_number, created_on, holder_clean
      ), per_company AS (
        SELECT company_number, company_name, trim(split_part(company_name, '(', 1)) AS family,
               count(*) AS live_charges, count(DISTINCT lender_slug) AS lender_count,
               string_agg(DISTINCT lender_slug, ', ') AS lenders, max(created_on) AS latest_charge
        FROM dedup GROUP BY 1, 2
      ), props AS (
        SELECT pp.company_number_candidate AS company_number,
               count(DISTINCT pt.title_number) AS titles_over_5m, sum(pt.price_paid) AS total_price_paid
        FROM public.property_proprietors pp
        JOIN public.property_titles pt ON pt.title_number = pp.title_number
        WHERE pt.price_paid >= 5000000 AND pp.company_number_candidate IS NOT NULL
        GROUP BY 1
      ), rows AS (
        SELECT pc.company_number, pc.company_name, pc.family, pc.live_charges, pc.lender_count, pc.lenders,
               pc.latest_charge, COALESCE(pr.titles_over_5m, 0) AS titles_over_5m,
               COALESCE(pr.total_price_paid, 0) AS total_price_paid,
               (pc.lender_count * 3 + least(pc.live_charges, 10)
                + CASE WHEN pc.latest_charge >= DATE '2024-01-01' THEN 5
                       WHEN pc.latest_charge >= DATE '2022-01-01' THEN 2 ELSE 0 END
                + CASE WHEN COALESCE(pr.total_price_paid, 0) >= 5000000 THEN 4 ELSE 0 END) AS score
        FROM per_company pc
        LEFT JOIN props pr ON pr.company_number = pc.company_number
        WHERE pc.family NOT ILIKE '%bank%' AND pc.family NOT ILIKE '%insurance%'
          AND pc.family NOT ILIKE '%assurance%' AND pc.family NOT ILIKE '%pensions%'
      ), filtered AS (
        SELECT * FROM rows
        WHERE ($1 = '' OR company_name ILIKE '%' || $1 || '%' OR family ILIKE '%' || $1 || '%' OR lenders ILIKE '%' || $1 || '%')
      )
      SELECT (SELECT count(*) FROM filtered)::integer AS total_results,
             COALESCE((SELECT jsonb_agg(to_jsonb(f) ORDER BY ${order})
                       FROM (SELECT * FROM filtered LIMIT $2 OFFSET $3) f), '[]'::jsonb) AS items
    `, [query, pageSize, (page - 1) * pageSize]);

    const row = result.rows[0] || {};
    const totalResults = row.total_results || 0;

    return reply({
      mode: 'lender_leads', q: query, sort: SORTS[sortKey] ? sortKey : 'score', page, page_size: pageSize,
      total_results: totalResults, total_pages: Math.ceil(totalResults / pageSize), items: row.items || [],
      note: 'Company-level associations from stored Companies House charges. Charge counts are not debt, price paid is not current valuation, and a property link does not prove title-specific security.'
    });
  } catch (error) {
    console.error('Lender leads query failed', error?.name || 'Error');
    return reply({ error: 'Unable to load lender leads. Please retry.' }, 503);
  }
};
