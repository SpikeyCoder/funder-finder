-- Send the queued reminder emails.
-- schedule_deadline_reminders() has queued them every hour since 2026-03, but
-- nothing called the function that sends them. pg_cron now does, five minutes
-- after the queue fills, the way invoke_purge_grant_uploads (20261224000000)
-- calls its function. A no-op until both Vault secrets exist.
CREATE OR REPLACE FUNCTION public.invoke_process_notifications()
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
    RAISE NOTICE 'invoke_process_notifications: vault secrets cron_secret / project_url are not set; skipping';
    RETURN;
  END IF;
  PERFORM net.http_post(
    url     := v_url || '/functions/v1/process-notifications',
    body    := '{"action":"all"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Cron-Secret', v_secret),
    timeout_milliseconds := 120000
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.invoke_process_notifications() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_job_id bigint;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'send-notification-emails';
  IF v_job_id IS NOT NULL THEN PERFORM cron.unschedule(v_job_id); END IF;
END $$;

SELECT cron.schedule(
  'send-notification-emails',
  '5 * * * *',
  $$SELECT public.invoke_process_notifications()$$
);

-- The queued reminders name the grant, as the emails do. Otherwise the same
-- function as in 20260315020001.
CREATE OR REPLACE FUNCTION public.schedule_deadline_reminders()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_today date := current_date;
BEGIN
  -- For each user with email notifications enabled,
  -- find tracked grants with deadlines matching their reminder intervals
  INSERT INTO notification_queue (id, user_id, email, type, payload, scheduled_for, created_at)
  SELECT
    gen_random_uuid(),
    np.user_id,
    au.email,
    'deadline_reminder',
    jsonb_build_object(
      'grant_id', tg.id,
      'funder_name', tg.funder_name,
      'grant_title', tg.grant_title,
      'grant_name', COALESCE(tg.grant_title, tg.funder_name),
      'deadline', tg.deadline,
      'days_until', (tg.deadline - v_today),
      'project_id', tg.project_id,
      'link', 'https://fundermatch.org/projects/' || tg.project_id || '/tracker'
    ),
    v_now,
    v_now
  FROM notification_preferences np
  JOIN auth.users au ON au.id = np.user_id
  JOIN tracked_grants tg ON tg.user_id = np.user_id
  JOIN pipeline_statuses ps ON ps.id = tg.status_id
  WHERE np.email_enabled = true
    AND tg.deadline IS NOT NULL
    AND tg.deadline >= v_today
    AND ps.is_terminal = false
    AND (tg.deadline - v_today) = ANY(np.deadline_reminders)
    -- Don't duplicate: skip if already queued for this grant+day combo
    AND NOT EXISTS (
      SELECT 1 FROM notification_queue nq
      WHERE nq.user_id = np.user_id
        AND nq.type = 'deadline_reminder'
        AND nq.payload->>'grant_id' = tg.id::text
        AND nq.payload->>'days_until' = ((tg.deadline - v_today))::text
    );

  -- Also schedule task reminders
  INSERT INTO notification_queue (id, user_id, email, type, payload, scheduled_for, created_at)
  SELECT
    gen_random_uuid(),
    np.user_id,
    au.email,
    'task_reminder',
    jsonb_build_object(
      'task_id', t.id,
      'task_title', t.title,
      'due_date', t.due_date,
      'days_until', (t.due_date - v_today),
      'grant_id', t.tracked_grant_id,
      'grant_name', tg.funder_name,
      'project_id', t.project_id,
      'link', 'https://fundermatch.org/tasks'
    ),
    v_now,
    v_now
  FROM notification_preferences np
  JOIN auth.users au ON au.id = np.user_id
  JOIN tasks t ON t.user_id = np.user_id
  JOIN tracked_grants tg ON tg.id = t.tracked_grant_id
  WHERE np.email_enabled = true
    AND t.due_date IS NOT NULL
    AND t.due_date >= v_today
    AND t.status != 'done'
    AND (t.due_date - v_today) = ANY(np.task_reminders)
    AND NOT EXISTS (
      SELECT 1 FROM notification_queue nq
      WHERE nq.user_id = np.user_id
        AND nq.type = 'task_reminder'
        AND nq.payload->>'task_id' = t.id::text
        AND nq.payload->>'days_until' = ((t.due_date - v_today))::text
    );

END;
$$;
