-- Delete the AI Grant Writer's uploads about a day after they were made.
-- ─────────────────────────────────────────────────────────────────────────────
-- The page deletes them when the user leaves it. This catches the rest: closed
-- or reloaded tabs, crashes and expired sign-ins.
--
-- storage.objects refuses a SQL DELETE (storage.protect_delete), and only the
-- Storage API removes the file itself, so pg_cron calls the purge-grant-uploads
-- function, which asks expired_grant_uploads() what to delete.
--
-- Two kinds of file are never listed:
--   * Project Workspace reference docs (`reference-docs/<user>/…`), which
--     users keep: only the grant writer's `<uuid>/<uuid>.<ext>` matches.
--   * files uploaded before 2026-12-22 03:00 UTC, when users had not been told
--     how long uploads are kept.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.expired_grant_uploads(p_limit integer)
RETURNS TABLE (name text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT o.name
  FROM storage.objects AS o
  WHERE o.bucket_id = 'grant-uploads'
    AND o.name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.[^/]+$'
    AND o.created_at >= '2026-12-22T03:00:00Z'
    AND o.created_at < now() - interval '24 hours'
  ORDER BY o.created_at
  LIMIT p_limit;
$$;

REVOKE EXECUTE ON FUNCTION public.expired_grant_uploads(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expired_grant_uploads(integer) TO service_role;

-- Called by pg_cron through pg_net, authenticated with CRON_SECRET from Vault,
-- like invoke_monitor_sweep (20261003140000). A no-op until both Vault secrets
-- exist.
CREATE OR REPLACE FUNCTION public.invoke_purge_grant_uploads()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_secret text;
  v_url text;
BEGIN
  SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1;
  SELECT rtrim(decrypted_secret, '/') INTO v_url FROM vault.decrypted_secrets WHERE name = 'project_url' LIMIT 1;
  IF v_secret IS NULL OR v_url IS NULL THEN
    RAISE NOTICE 'invoke_purge_grant_uploads: vault secrets cron_secret / project_url are not set; skipping';
    RETURN;
  END IF;
  PERFORM net.http_post(
    url     := v_url || '/functions/v1/purge-grant-uploads',
    body    := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Cron-Secret', v_secret),
    timeout_milliseconds := 120000
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.invoke_purge_grant_uploads() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_job_id bigint;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'purge-grant-uploads';
  IF v_job_id IS NOT NULL THEN PERFORM cron.unschedule(v_job_id); END IF;
END $$;

SELECT cron.schedule(
  'purge-grant-uploads',
  '10 * * * *',
  $$SELECT public.invoke_purge_grant_uploads()$$
);
