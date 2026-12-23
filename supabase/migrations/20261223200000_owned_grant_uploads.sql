-- owned_grant_uploads: which of these grant-uploads files did this user upload?
-- ─────────────────────────────────────────────────────────────────────────────
-- grant-writer and ai-draft check that the caller owns an uploaded file before
-- they read it with the service role. They queried storage.objects through the
-- REST API, which does not expose the storage schema, so every lookup failed
-- with "Invalid schema: storage": grant-writer refused any request that had
-- uploads, and ai-draft drafted without the uploaded file's text.
--
-- owner_id is what the bucket's policies check too (20261013030000).
-- SECURITY INVOKER: service_role, the only role allowed to call this, can
-- already read storage.objects.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.owned_grant_uploads(p_user_id uuid, p_names text[])
RETURNS TABLE (name text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT o.name
  FROM storage.objects AS o
  WHERE o.bucket_id = 'grant-uploads'
    AND o.owner_id = p_user_id::text
    AND o.name = ANY (p_names);
$$;

REVOKE EXECUTE ON FUNCTION public.owned_grant_uploads(uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.owned_grant_uploads(uuid, text[]) TO service_role;
