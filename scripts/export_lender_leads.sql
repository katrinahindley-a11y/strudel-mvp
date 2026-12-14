-- Full lender-lead export: every live-charge company, ranked.
-- psql "$DATABASE_URL" -f scripts/export_lender_leads.sql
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
         string_agg(DISTINCT lender_slug, ' | ') AS lenders, max(created_on) AS latest_charge
  FROM dedup GROUP BY 1, 2
), props AS (
  SELECT pp.company_number_candidate AS company_number,
         count(DISTINCT pt.title_number) AS titles_over_5m, sum(pt.price_paid) AS total_price_paid
  FROM public.property_proprietors pp
  JOIN public.property_titles pt ON pt.title_number = pp.title_number
  WHERE pt.price_paid >= 5000000 AND pp.company_number_candidate IS NOT NULL
  GROUP BY 1
)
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
ORDER BY score DESC, total_price_paid DESC;

-- To write CSV instead: replace the SELECT with
-- \copy ( <the SELECT above> ) TO 'output/lender_leads_all.csv' WITH (FORMAT csv, HEADER true)
