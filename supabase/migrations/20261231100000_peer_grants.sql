-- match-funders reads every recent grant to a peer nonprofit. The API returns at
-- most 1,000 rows of a table at once, so the funders of a well-known one were
-- missed: St. Jude has 12,000 such grants. A single JSON value has no such limit.

-- The grants since a year to these EINs or, without any, to the names that match
-- a tsquery of words (in a state, if given), newest first.
CREATE OR REPLACE FUNCTION public.peer_grants(
  _since integer, _max integer, _eins text[] DEFAULT NULL, _words text DEFAULT NULL, _state text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = ''
-- Each search is planned for its own values: a plan for any would not use the indexes.
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  _grants jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') INTO _grants
    FROM (
      SELECT g.id, g.foundation_id, g.grant_year, g.grant_amount, g.grantee_name, g.grantee_ein,
             g.purpose_text, g.ntee_code, g.mission_signal_text
        FROM public.foundation_grants g
       WHERE g.grant_year >= _since
         AND CASE WHEN _eins IS NOT NULL THEN g.grantee_ein = ANY (_eins)
                  ELSE public.grantee_words(g) @@ pg_catalog.to_tsquery('pg_catalog.simple', _words) END
         AND (_state IS NULL OR g.grantee_state = _state)
       ORDER BY g.grant_year DESC, g.grant_amount DESC NULLS LAST, g.id
       LIMIT _max
    ) r;
  RETURN _grants;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.peer_grants(integer, integer, text[], text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.peer_grants(integer, integer, text[], text, text) TO service_role;
