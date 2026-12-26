-- The words of each grant's purpose, which suggest-peers searches: as written,
-- with whatever joins or separates them left out, so "after-school" is the same
-- as "after school". Its searches read far less of this index than of
-- idx_grants_purpose_trgm, which is too big to stay in memory.
--
-- The index holds the state too, so a search for one state doesn't read the
-- matching grants of every other from the disk.
--
-- Building it takes minutes on production, so raise statement_timeout, and
-- blocks writes to the table, so not while grants are being imported.
-- suggest-peers needs all of this: deploy that after.

-- Lets a GIN index hold a plain column such as the state.
CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA extensions;

-- The API offers it as a column to filter by. Without SET search_path, so that
-- it is inlined and a search can use the index; everything it names is in
-- pg_catalog.
CREATE OR REPLACE FUNCTION public.purpose_words(g public.foundation_grants)
RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig,
    pg_catalog.regexp_replace(g.purpose_text, '[^[:alnum:]]+', ' ', 'g'))
$$;

CREATE INDEX IF NOT EXISTS idx_grants_state_purpose_words
  ON public.foundation_grants USING gin (
    grantee_state,
    to_tsvector('pg_catalog.simple'::regconfig, regexp_replace(purpose_text, '[^[:alnum:]]+', ' ', 'g')));
