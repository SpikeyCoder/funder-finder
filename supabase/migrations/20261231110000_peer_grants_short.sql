-- What match-funders gets of a well-known peer is up to 6 MB: each grant comes with
-- the name of its grantee and its purpose, though thousands are to the same
-- organization. This gives the grants of public.peer_grants in a fifth of that.

-- {"grantees": [[name, ein], ...], "grants": [[id, foundation_id, grant_year,
-- grant_amount, grantee, described], ...]}, newest first. The id is the start of
-- the grant's, which no other of the same foundation has. grantee is a place in
-- grantees, from 0, and described is 1 if the mission or category is known, else
-- 0. With _details, the purpose and the category follow.
CREATE OR REPLACE FUNCTION public.peer_grants_short(
  _since integer, _max integer, _eins text[] DEFAULT NULL, _words text DEFAULT NULL, _state text DEFAULT NULL,
  _details boolean DEFAULT false)
RETURNS json
LANGUAGE plpgsql STABLE
SET search_path = ''
-- Each search is planned for its own values: a plan for any would not use the indexes.
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  _found json;
BEGIN
  WITH newest AS (
    SELECT g.id, g.foundation_id, g.grant_year, g.grant_amount, coalesce(g.grantee_name, '') AS name, g.grantee_ein AS ein,
           g.ntee_code, coalesce(nullif(g.mission_signal_text, ''), nullif(g.ntee_code, '')) IS NOT NULL AS described,
           CASE WHEN _details THEN g.purpose_text END AS purpose_text
      FROM public.foundation_grants g
     WHERE g.grant_year >= _since
       AND CASE WHEN _eins IS NOT NULL THEN g.grantee_ein = ANY (_eins)
                ELSE public.grantee_words(g) @@ pg_catalog.to_tsquery('pg_catalog.simple', _words) END
       AND (_state IS NULL OR g.grantee_state = _state)
     ORDER BY g.grant_year DESC, g.grant_amount DESC NULLS LAST, g.id
     LIMIT _max
  ), numbered AS MATERIALIZED (
    SELECT n.*, dense_rank() OVER (ORDER BY n.name COLLATE "C", n.ein COLLATE "C") - 1 AS grantee
      FROM newest n
  )
  SELECT json_build_object(
    'grantees', (
      SELECT coalesce(json_agg(json_build_array(d.name, d.ein) ORDER BY d.grantee), '[]')
        FROM (SELECT DISTINCT n.grantee, n.name, n.ein FROM numbered n) d),
    'grants', (
      SELECT coalesce(json_agg(
               CASE WHEN _details
                 THEN json_build_array(left(n.id::text, 13), n.foundation_id, n.grant_year, n.grant_amount, n.grantee, n.described::int, n.purpose_text, n.ntee_code)
                 ELSE json_build_array(left(n.id::text, 13), n.foundation_id, n.grant_year, n.grant_amount, n.grantee, n.described::int)
               END ORDER BY n.grant_year DESC, n.grant_amount DESC NULLS LAST, n.id), '[]')
        FROM numbered n)
  ) INTO _found;
  RETURN _found;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.peer_grants_short(integer, integer, text[], text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.peer_grants_short(integer, integer, text[], text, text, boolean) TO service_role;
