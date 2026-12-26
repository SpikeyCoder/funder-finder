-- For match-funders' three slowest lookups, on production-sized tables.
--
-- Building the first index takes minutes on production, so raise
-- statement_timeout, and all of them block writes to their tables, so not while
-- grants are being imported. match-funders needs grantee_words: deploy it after.

-- The grants to a peer, by the words of its name. idx_grants_grantee_name_trgm
-- finds them in every state, and each one is then read from the table; this has
-- the state too. The words are split as match-funders splits a name: at
-- anything but a-z and 0-9.
CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA extensions;

-- The API offers it as a column to filter by. Without SET search_path, so that
-- it is inlined and a search can use the index; everything it names is in
-- pg_catalog.
CREATE OR REPLACE FUNCTION public.grantee_words(g public.foundation_grants)
RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig,
    pg_catalog.regexp_replace(g.grantee_name, '[^a-zA-Z0-9]+', ' ', 'g'))
$$;

CREATE INDEX IF NOT EXISTS idx_grants_state_grantee_words
  ON public.foundation_grants USING gin (
    grantee_state,
    to_tsvector('pg_catalog.simple'::regconfig, regexp_replace(grantee_name, '[^a-zA-Z0-9]+', ' ', 'g')));

-- Which foundations have a filing that was read: answered from the index alone.
CREATE INDEX IF NOT EXISTS idx_foundation_filings_foundation_status
  ON public.foundation_filings (foundation_id, parse_status);

-- Organizations by their exact name. 20260315010007 has this index too, but
-- production doesn't, and used a trigram index instead.
CREATE INDEX IF NOT EXISTS idx_recipient_orgs_name
  ON public.recipient_organizations (name);
