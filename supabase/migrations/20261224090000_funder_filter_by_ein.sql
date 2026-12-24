-- Lets the funder filter keep only the funders it is given (p_eins), so "Only
-- Gives to Peers" filters every page of results and counts them right. The
-- rest of the function is unchanged. A new parameter makes a new function, so
-- the old one goes; calls without p_eins work as before.

DROP FUNCTION IF EXISTS public.filter_funders_grant_level(text, text, text, text, numeric, numeric, text, text, text, text, text, integer, integer);

CREATE OR REPLACE FUNCTION public.filter_funders_grant_level(
  p_query text DEFAULT NULL::text,
  p_states_csv text DEFAULT ''::text,
  p_ntee_codes_csv text DEFAULT ''::text,
  p_funder_types_csv text DEFAULT ''::text,
  p_grant_size_min numeric DEFAULT NULL::numeric,
  p_grant_size_max numeric DEFAULT NULL::numeric,
  p_locations_served_csv text DEFAULT ''::text,
  p_funding_types_csv text DEFAULT ''::text,
  p_localities_csv text DEFAULT ''::text,
  p_sort_by text DEFAULT 'total_giving'::text,
  p_sort_order text DEFAULT 'desc'::text,
  p_page integer DEFAULT 1,
  p_per_page integer DEFAULT 25,
  p_eins text[] DEFAULT NULL::text[]
)
 RETURNS TABLE(funder_id text, ein text, name text, state text, entity_type text, ntee_code text, total_giving numeric, avg_grant_size numeric, grant_count bigint, grant_range_min integer, grant_range_max integer, total_count bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_page integer := greatest(coalesce(p_page, 1), 1);
  v_per_page integer := least(greatest(coalesce(p_per_page, 25), 1), 200);
  v_offset integer := (v_page - 1) * v_per_page;
begin
  return query
  with parsed as (
    select
      coalesce(array(select upper(trim(v)) from unnest(string_to_array(nullif(p_states_csv, ''), ',')) as v where trim(v) <> ''), array[]::text[]) as states,
      coalesce(array(select upper(trim(v)) from unnest(string_to_array(nullif(p_ntee_codes_csv, ''), ',')) as v where trim(v) <> ''), array[]::text[]) as ntee_codes,
      coalesce(array(select trim(v) from unnest(string_to_array(nullif(p_funder_types_csv, ''), ',')) as v where trim(v) <> ''), array[]::text[]) as funder_types,
      coalesce(array(select upper(trim(v)) from unnest(string_to_array(nullif(p_locations_served_csv, ''), ',')) as v where trim(v) <> ''), array[]::text[]) as locations_served,
      coalesce(array(select lower(trim(v)) from unnest(string_to_array(nullif(p_funding_types_csv, ''), ',')) as v where trim(v) <> ''), array[]::text[]) as funding_types,
      coalesce(array(select upper(trim(v)) from unnest(string_to_array(nullif(p_localities_csv, ''), ',')) as v where trim(v) <> ''), array[]::text[]) as localities
  ),
  ntee_match as (
    select gp.foundation_id from parsed p
    join public.foundation_grant_ntee_profiles gp
      on cardinality(p.ntee_codes) > 0 and gp.ntee_prefixes && p.ntee_codes
  ),
  location_match as (
    select glp.foundation_id from parsed p
    join public.foundation_grant_location_profiles glp
      on cardinality(p.locations_served) > 0 and glp.location_tokens && p.locations_served
  ),
  funding_type_match as (
    select fp.foundation_id from parsed p
    join public.foundation_grant_funding_type_profiles fp
      on cardinality(p.funding_types) > 0 and fp.funding_type_tokens && p.funding_types
  ),
  locality_match as (
    select lp.foundation_id from parsed p
    join public.foundation_grant_locality_profiles lp
      on cardinality(p.localities) > 0
     and (
       lp.locality_tokens && p.localities
       or exists (
         select 1 from unnest(lp.locality_tokens) as lt
         join unnest(p.localities) as req on lt like '%' || req || '%'
       )
     )
  ),
  filtered as (
    select m.*
    from public.mv_funder_search_index m
    cross join parsed p
    where m.grant_count > 0
      and (p_eins is null or m.ein = any(p_eins))
      and (p_query is null or btrim(p_query) = '' or m.search_vector @@ websearch_to_tsquery('english',
  p_query))
      and (cardinality(p.states) = 0 or upper(coalesce(m.state, '')) = any(p.states))
      and (cardinality(p.funder_types) = 0 or m.entity_type = any(p.funder_types))
      and (p_grant_size_min is null or p_grant_size_min <= 0 or m.avg_grant_size >= p_grant_size_min)
      and (p_grant_size_max is null or p_grant_size_max <= 0 or m.avg_grant_size <= p_grant_size_max)
      and (cardinality(p.locations_served) = 0 or exists (select 1 from location_match lm where lm.foundation_id = m.funder_id))
      and (cardinality(p.ntee_codes) = 0 or exists (select 1 from ntee_match nm where nm.foundation_id = m.funder_id))
      and (cardinality(p.funding_types) = 0 or exists (select 1 from funding_type_match fm where fm.foundation_id = m.funder_id))
      and (cardinality(p.localities) = 0 or exists (select 1 from locality_match lcm where lcm.foundation_id = m.funder_id))
  )
  select
    f.funder_id::text, f.ein::text, f.name::text, f.state::text, f.entity_type::text, f.ntee_code::text,
    f.total_giving::numeric, f.avg_grant_size::numeric, f.grant_count::bigint,
    f.grant_range_min::integer, f.grant_range_max::integer,
    count(*) over ()::bigint as total_count
  from filtered f
  order by
    case when p_sort_by = 'name' and lower(p_sort_order) = 'asc' then f.name end asc nulls last,
    case when p_sort_by = 'name' and lower(p_sort_order) = 'desc' then f.name end desc nulls last,
    case when p_sort_by = 'state' and lower(p_sort_order) = 'asc' then f.state end asc nulls last,
    case when p_sort_by = 'state' and lower(p_sort_order) = 'desc' then f.state end desc nulls last,
    case when p_sort_by = 'entity_type' and lower(p_sort_order) = 'asc' then f.entity_type end asc nulls last,
    case when p_sort_by = 'entity_type' and lower(p_sort_order) = 'desc' then f.entity_type end desc nulls last,
    case when p_sort_by = 'avg_grant_size' and lower(p_sort_order) = 'asc' then f.avg_grant_size end asc nulls last,
    case when p_sort_by = 'avg_grant_size' and lower(p_sort_order) = 'desc' then f.avg_grant_size end desc nulls last,
    case when p_sort_by = 'grant_count' and lower(p_sort_order) = 'asc' then f.grant_count end asc nulls last,
    case when p_sort_by = 'grant_count' and lower(p_sort_order) = 'desc' then f.grant_count end desc nulls last,
    case when p_sort_by = 'total_giving' and lower(p_sort_order) = 'asc' then f.total_giving end asc nulls last,
    case when p_sort_by = 'total_giving' and lower(p_sort_order) = 'desc' then f.total_giving end desc nulls last,
    f.total_giving desc nulls last,
    f.name asc nulls last
  offset v_offset
  limit v_per_page;
end;
$function$;

-- Only the filter-funders function calls it, with the service role
REVOKE ALL ON FUNCTION public.filter_funders_grant_level(text, text, text, text, numeric, numeric, text, text, text, text, text, integer, integer, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.filter_funders_grant_level(text, text, text, text, numeric, numeric, text, text, text, text, text, integer, integer, text[]) TO service_role;
