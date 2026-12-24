-- The February 2026 import saved funders under their EIN without its leading
-- zero ("61532898"). Later imports used all nine digits ("061532898"), so 1,070
-- foundations are listed twice and 177 only under the short form. Keep one
-- entry each, under the nine digits, with everything both entries held.
--
-- Removes the short entries for good. Apply once, away from the daily grant
-- sync (09:00 UTC). Everything here succeeds together or not at all.

BEGIN;
SET LOCAL statement_timeout = '20min';
LOCK TABLE public.funders IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE funder_pair ON COMMIT DROP AS
SELECT id AS short_id, lpad(id, 9, '0') AS long_id
FROM public.funders WHERE id ~ '^[0-9]{1,8}$';
CREATE UNIQUE INDEX ON funder_pair (short_id);
CREATE UNIQUE INDEX ON funder_pair (long_id);
ANALYZE funder_pair;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM funder_pair p JOIN public.funders f ON f.id IN (p.short_id, p.long_id)
              WHERE f.foundation_ein IS DISTINCT FROM p.long_id) THEN
    RAISE EXCEPTION 'A short id does not match its EIN';
  END IF;
END $$;

-- 1. The nine-digit entry, with what only the short one knew
INSERT INTO public.funders (id, name, type, foundation_ein, description, focus_areas, total_giving,
  asset_amount, income_amount, contact_name, contact_title, contact_email, grant_range_min, grant_range_max,
  next_step, contact_url, programs_url, apply_url, news_url, last_synced, created_at, website_last_checked,
  website, discovered_apply_url, apply_url_recheck_at)
SELECT p.long_id, s.name, s.type, p.long_id, s.description, s.focus_areas, s.total_giving,
  s.asset_amount, s.income_amount, s.contact_name, s.contact_title, s.contact_email, s.grant_range_min, s.grant_range_max,
  s.next_step, s.contact_url, s.programs_url, s.apply_url, s.news_url, s.last_synced, s.created_at, s.website_last_checked,
  s.website, s.discovered_apply_url, s.apply_url_recheck_at
FROM funder_pair p JOIN public.funders s ON s.id = p.short_id
ON CONFLICT (id) DO NOTHING;

UPDATE public.funders l
SET description = coalesce(l.description, s.description),
    ntee_code = coalesce(l.ntee_code, s.ntee_code),
    city = coalesce(l.city, s.city),
    state = coalesce(l.state, s.state),
    total_giving = coalesce(l.total_giving, s.total_giving),
    asset_amount = coalesce(l.asset_amount, s.asset_amount),
    income_amount = coalesce(l.income_amount, s.income_amount),
    contact_name = coalesce(l.contact_name, s.contact_name),
    contact_title = coalesce(l.contact_title, s.contact_title),
    contact_email = coalesce(l.contact_email, s.contact_email),
    grant_range_min = coalesce(l.grant_range_min, s.grant_range_min),
    grant_range_max = coalesce(l.grant_range_max, s.grant_range_max),
    next_step = coalesce(l.next_step, s.next_step),
    type = CASE WHEN s.type = 'corporate' THEN s.type ELSE l.type END,
    focus_areas = CASE WHEN coalesce(cardinality(l.focus_areas), 0) = 0 THEN s.focus_areas ELSE l.focus_areas END,
    raw_data = CASE WHEN l.raw_data IS NULL OR l.raw_data = '{}' THEN s.raw_data ELSE l.raw_data END
FROM funder_pair p JOIN public.funders s ON s.id = p.short_id
WHERE l.id = p.long_id;

-- What was found on a website goes with that website only
UPDATE public.funders l
SET website = coalesce(l.website, s.website),
    contact_url = coalesce(l.contact_url, s.contact_url),
    programs_url = coalesce(l.programs_url, s.programs_url),
    apply_url = coalesce(l.apply_url, s.apply_url),
    news_url = coalesce(l.news_url, s.news_url),
    discovered_apply_url = coalesce(l.discovered_apply_url, s.discovered_apply_url),
    website_last_checked = greatest(l.website_last_checked, s.website_last_checked),
    apply_url_recheck_at = greatest(l.apply_url_recheck_at, s.apply_url_recheck_at)
FROM funder_pair p JOIN public.funders s ON s.id = p.short_id
WHERE l.id = p.long_id
  AND (l.website IS NULL OR public.funder_website_key(l.website) = public.funder_website_key(s.website));

-- 2. One copy of each tax filing: the one with the most grants read from it
CREATE TEMP TABLE filing_choice ON COMMIT DROP AS
SELECT f.id, f.foundation_id, p.long_id, coalesce(n.grants, 0) AS grants,
  row_number() OVER (
    PARTITION BY p.long_id, f.object_id
    ORDER BY coalesce(n.grants, 0) DESC, (f.parse_status = 'parsed') DESC, (f.foundation_id = p.long_id) DESC
  ) = 1 AS keep
FROM funder_pair p
JOIN public.foundation_filings f ON f.foundation_id IN (p.short_id, p.long_id)
LEFT JOIN LATERAL (SELECT count(*) AS grants FROM public.foundation_grants g WHERE g.filing_id = f.id) n ON true;
CREATE UNIQUE INDEX ON filing_choice (id);
ANALYZE filing_choice;

DELETE FROM public.foundation_grants g USING filing_choice c WHERE g.filing_id = c.id AND NOT c.keep;
DELETE FROM public.foundation_filings f USING filing_choice c WHERE f.id = c.id AND NOT c.keep;
UPDATE public.foundation_filings f SET foundation_id = p.long_id FROM funder_pair p WHERE f.foundation_id = p.short_id;
UPDATE public.foundation_grants g SET foundation_id = p.long_id FROM funder_pair p WHERE g.foundation_id = p.short_id;

-- 3. People's saved funders. Someone who saved both entries keeps one.
UPDATE public.saved_funders l
SET status = CASE WHEN l.status = 'researching' THEN s.status ELSE l.status END,
    notes = nullif(concat_ws(E'\n\n', nullif(l.notes, ''), nullif(s.notes, '')), ''),
    saved_at = least(l.saved_at, s.saved_at)
FROM funder_pair p JOIN public.saved_funders s ON s.funder_id = p.short_id
WHERE l.funder_id = p.long_id AND l.user_id = s.user_id;

DELETE FROM public.saved_funders s USING funder_pair p, public.saved_funders l
WHERE s.funder_id = p.short_id AND l.funder_id = p.long_id AND l.user_id = s.user_id;

UPDATE public.saved_funders s
SET funder_id = p.long_id, funder_data = s.funder_data || jsonb_build_object('id', p.long_id)
FROM funder_pair p WHERE s.funder_id = p.short_id;

UPDATE public.search_signal_events e SET foundation_id = p.long_id FROM funder_pair p WHERE e.foundation_id = p.short_id;

-- 4. What search filters by: everything either entry's grants showed
INSERT INTO public.foundation_grant_ntee_profiles AS t (foundation_id, ntee_prefixes, updated_at)
SELECT p.long_id, array_agg(DISTINCT v ORDER BY v), now()
FROM funder_pair p JOIN public.foundation_grant_ntee_profiles o ON o.foundation_id IN (p.short_id, p.long_id), unnest(o.ntee_prefixes) v
GROUP BY p.long_id
ON CONFLICT (foundation_id) DO UPDATE SET ntee_prefixes = EXCLUDED.ntee_prefixes, updated_at = EXCLUDED.updated_at;

INSERT INTO public.foundation_grant_locality_profiles AS t (foundation_id, locality_tokens, updated_at)
SELECT p.long_id, array_agg(DISTINCT v ORDER BY v), now()
FROM funder_pair p JOIN public.foundation_grant_locality_profiles o ON o.foundation_id IN (p.short_id, p.long_id), unnest(o.locality_tokens) v
GROUP BY p.long_id
ON CONFLICT (foundation_id) DO UPDATE SET locality_tokens = EXCLUDED.locality_tokens, updated_at = EXCLUDED.updated_at;

INSERT INTO public.foundation_grant_location_profiles AS t (foundation_id, location_tokens, updated_at)
SELECT p.long_id, array_agg(DISTINCT v ORDER BY v), now()
FROM funder_pair p JOIN public.foundation_grant_location_profiles o ON o.foundation_id IN (p.short_id, p.long_id), unnest(o.location_tokens) v
GROUP BY p.long_id
ON CONFLICT (foundation_id) DO UPDATE SET location_tokens = EXCLUDED.location_tokens, updated_at = EXCLUDED.updated_at;

INSERT INTO public.foundation_grant_funding_type_profiles AS t (foundation_id, funding_type_tokens, updated_at)
SELECT p.long_id, array_agg(DISTINCT v ORDER BY v), now()
FROM funder_pair p JOIN public.foundation_grant_funding_type_profiles o ON o.foundation_id IN (p.short_id, p.long_id), unnest(o.funding_type_tokens) v
GROUP BY p.long_id
ON CONFLICT (foundation_id) DO UPDATE SET funding_type_tokens = EXCLUDED.funding_type_tokens, updated_at = EXCLUDED.updated_at;

-- 5. Totals and the five-year summary, recounted as scripts/sync-grant-history.js does
UPDATE public.funders f SET grant_count = c.n, total_grant_amount = c.amount
FROM (SELECT p.long_id, count(g.id) AS n, coalesce(round(sum(g.grant_amount)), 0) AS amount
      FROM funder_pair p LEFT JOIN public.foundation_grants g ON g.foundation_id = p.long_id GROUP BY 1) c
WHERE f.id = c.long_id;

WITH recent AS MATERIALIZED (
  SELECT g.foundation_id, g.grant_amount, g.grantee_budget_band AS band,
    upper(nullif(g.grantee_state, '')) AS state, upper(nullif(g.ntee_code, '')) AS ntee,
    coalesce(g.grantee_state, '') <> '' OR coalesce(g.grantee_country, '') <> '' AS located,
    coalesce(g.purpose_text, '') <> '' OR coalesce(g.ntee_code, '') <> '' OR coalesce(g.mission_signal_text, '') <> '' AS signal
  FROM public.foundation_grants g JOIN funder_pair p ON p.long_id = g.foundation_id
  WHERE g.grant_year >= extract(year FROM now() AT TIME ZONE 'UTC') - 5
), region (region, states) AS (VALUES
  ('northeast', '{CT,ME,MA,NH,NJ,NY,PA,RI,VT}'::text[]),
  ('midwest', '{IL,IN,IA,KS,MI,MN,MO,NE,ND,OH,SD,WI}'),
  ('south', '{AL,AR,DE,DC,FL,GA,KY,LA,MD,MS,NC,OK,SC,TN,TX,VA,WV}'),
  ('west', '{AK,AZ,CA,CO,HI,ID,MT,NV,NM,OR,UT,WA,WY}')
), states AS (
  SELECT foundation_id, jsonb_agg(jsonb_build_object('state', state, 'count', n, 'region', region) ORDER BY n DESC, state) AS top
  FROM (SELECT foundation_id, state, count(*) AS n,
               row_number() OVER (PARTITION BY foundation_id ORDER BY count(*) DESC, state) AS r
        FROM recent WHERE state IS NOT NULL GROUP BY 1, 2) s
  LEFT JOIN region ON s.state = ANY (region.states) WHERE r <= 5 GROUP BY 1
), codes AS (
  SELECT foundation_id, jsonb_agg(jsonb_build_object('code', ntee, 'count', n) ORDER BY n DESC, ntee) AS top
  FROM (SELECT foundation_id, ntee, count(*) AS n,
               row_number() OVER (PARTITION BY foundation_id ORDER BY count(*) DESC, ntee) AS r
        FROM recent WHERE ntee IS NOT NULL GROUP BY 1, 2) c WHERE r <= 5 GROUP BY 1
), summary AS (
  SELECT foundation_id, count(*) AS n, count(band) AS banded,
    count(*) FILTER (WHERE located) AS located, count(*) FILTER (WHERE signal) AS signal,
    (array_agg(grant_amount ORDER BY grant_amount) FILTER (WHERE grant_amount IS NOT NULL))[count(grant_amount) / 2 + 1] AS median_amount,
    (array_agg(band ORDER BY band) FILTER (WHERE band IS NOT NULL))[count(band) / 2 + 1] AS median_band,
    jsonb_build_object('band_1', count(*) FILTER (WHERE band = 1), 'band_2', count(*) FILTER (WHERE band = 2),
                       'band_3', count(*) FILTER (WHERE band = 3), 'band_4', count(*) FILTER (WHERE band = 4)) AS bands
  FROM recent GROUP BY 1
)
INSERT INTO public.foundation_history_features AS t (foundation_id, grants_last_5y_count, grants_with_budget_count,
  grants_with_location_count, grants_with_mission_signal_count, median_grant_amount, median_grantee_budget_band,
  budget_band_distribution, top_states, top_ntee_codes, data_completeness_score, refreshed_at)
SELECT p.long_id, coalesce(s.n, 0), coalesce(s.banded, 0), coalesce(s.located, 0), coalesce(s.signal, 0),
  s.median_amount, s.median_band, coalesce(s.bands, '{}'), coalesce(st.top, '[]'), coalesce(c.top, '[]'),
  coalesce(round(s.banded::numeric / s.n * 0.4 + s.located::numeric / s.n * 0.2 + s.signal::numeric / s.n * 0.3
                 + least(s.n / 25.0, 1) * 0.1, 4), 0), now()
FROM funder_pair p
LEFT JOIN summary s ON s.foundation_id = p.long_id
LEFT JOIN states st ON st.foundation_id = p.long_id
LEFT JOIN codes c ON c.foundation_id = p.long_id
ON CONFLICT (foundation_id) DO UPDATE SET
  grants_last_5y_count = EXCLUDED.grants_last_5y_count, grants_with_budget_count = EXCLUDED.grants_with_budget_count,
  grants_with_location_count = EXCLUDED.grants_with_location_count,
  grants_with_mission_signal_count = EXCLUDED.grants_with_mission_signal_count,
  median_grant_amount = EXCLUDED.median_grant_amount, median_grantee_budget_band = EXCLUDED.median_grantee_budget_band,
  budget_band_distribution = EXCLUDED.budget_band_distribution, top_states = EXCLUDED.top_states,
  top_ntee_codes = EXCLUDED.top_ntee_codes, data_completeness_score = EXCLUDED.data_completeness_score,
  refreshed_at = EXCLUDED.refreshed_at, updated_at = now();

-- 6. Remove the short entries, once nothing but their own summaries hangs on them
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.foundation_filings f JOIN funder_pair p ON p.short_id = f.foundation_id)
     OR EXISTS (SELECT 1 FROM public.foundation_grants g JOIN funder_pair p ON p.short_id = g.foundation_id)
     OR EXISTS (SELECT 1 FROM public.saved_funders s JOIN funder_pair p ON p.short_id = s.funder_id)
     OR EXISTS (SELECT 1 FROM public.search_signal_events e JOIN funder_pair p ON p.short_id = e.foundation_id)
     OR (SELECT count(*) FROM public.foundation_grants g JOIN funder_pair p ON p.long_id = g.foundation_id)
        IS DISTINCT FROM (SELECT coalesce(sum(grants), 0)::bigint FROM filing_choice WHERE keep) THEN
    RAISE EXCEPTION 'Short entries still hold data, or grants went missing';
  END IF;
END $$;
DELETE FROM public.funders f USING funder_pair p WHERE f.id = p.short_id;

-- The IRS names search knows them by, until the monthly IRS sync sets them again
INSERT INTO public.org_search_alias (kind, id, alt_match)
SELECT 'funder', p.long_id, a.alt_match
FROM funder_pair p JOIN public.org_search_alias a ON a.kind = 'funder' AND a.id = p.short_id
ON CONFLICT (kind, id) DO NOTHING;
DELETE FROM public.org_search_alias a USING funder_pair p WHERE a.kind = 'funder' AND a.id = p.short_id;

-- 7. Saved search results name the old entries; Browse reads its own copy
DELETE FROM public.search_cache;
REFRESH MATERIALIZED VIEW public.mv_funder_search_index;

-- 8. Refuse short ids from now on, also from a tab opened before this ran
ALTER TABLE public.saved_funders ADD CONSTRAINT saved_funders_funder_id_nine_digits CHECK (funder_id !~ '^[0-9]{1,8}$');
ALTER TABLE public.funders ADD CONSTRAINT funders_id_nine_digits CHECK (id !~ '^[0-9]{1,8}$');

COMMIT;
