-- The weekly digest and "Compliance deadline approaching" in Settings: both
-- were saved, and nothing ever queued their emails. Queued here every hour,
-- before process-notifications sends at five past.
CREATE OR REPLACE FUNCTION public.queue_digests_and_report_reminders()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'utc')::date;
BEGIN
  -- Once a week, on the chosen day from 13:00 UTC (morning in the US), to
  -- people with something due in the next 14 days
  IF extract(hour FROM v_now AT TIME ZONE 'utc') >= 13 THEN
    INSERT INTO public.notification_queue (user_id, email, type, payload, scheduled_for)
    SELECT np.user_id, au.email, 'weekly_digest',
           jsonb_build_object('deadlines', d.items, 'tasks', t.items, 'link', 'https://fundermatch.org/dashboard'),
           v_now
      FROM public.notification_preferences np
      JOIN auth.users au ON au.id = np.user_id AND au.email IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object('name', x.name, 'date', x.deadline) ORDER BY x.deadline), '[]') AS items
          FROM (SELECT coalesce(nullif(tg.grant_title, ''), tg.funder_name) AS name, tg.deadline
                  FROM public.tracked_grants tg
                  JOIN public.pipeline_statuses ps ON ps.id = tg.status_id AND NOT ps.is_terminal
                 WHERE tg.user_id = np.user_id AND tg.deadline BETWEEN v_today AND v_today + 14
                 ORDER BY tg.deadline LIMIT 20) x
      ) d
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object('name', x.title, 'date', x.due_date) ORDER BY x.due_date), '[]') AS items
          FROM (SELECT tk.title, tk.due_date
                  FROM public.tasks tk
                 WHERE np.user_id IN (tk.user_id, tk.assignee_user_id)
                   AND tk.status <> 'done' AND tk.due_date BETWEEN v_today AND v_today + 14
                 ORDER BY tk.due_date LIMIT 20) x
      ) t
     WHERE np.email_enabled AND np.weekly_digest
       AND np.digest_day = extract(dow FROM v_today)
       AND (d.items <> '[]' OR t.items <> '[]')
       AND NOT EXISTS (SELECT 1 FROM public.notification_queue nq
                        WHERE nq.user_id = np.user_id AND nq.type = 'weekly_digest'
                          AND nq.created_at > v_now - interval '6 days');
  END IF;

  -- Post-award requirements, as many days before as the person's deadline reminders
  INSERT INTO public.notification_queue (user_id, email, type, payload, scheduled_for)
  SELECT np.user_id, au.email, 'report_reminder',
         jsonb_build_object(
           'requirement_id', c.id,
           'report_title', c.title,
           'grant_name', coalesce(nullif(tg.grant_title, ''), tg.funder_name),
           'due_date', c.due_date,
           'days_until', c.due_date - v_today,
           'link', 'https://fundermatch.org/projects/' || tg.project_id || '/tracker'),
         v_now
    FROM public.notification_preferences np
    JOIN auth.users au ON au.id = np.user_id AND au.email IS NOT NULL
    JOIN public.compliance_requirements c ON c.user_id = np.user_id
    JOIN public.tracked_grants tg ON tg.id = c.tracked_grant_id
     AND private.project_permission(tg.project_id, c.user_id) IS NOT NULL
   WHERE np.email_enabled
     AND (np.team_notifications ->> 'compliance_deadline') IS DISTINCT FROM 'false'
     AND c.status NOT IN ('submitted', 'approved')
     AND c.due_date >= v_today
     AND (c.due_date - v_today) = ANY (np.deadline_reminders)
     AND NOT EXISTS (SELECT 1 FROM public.notification_queue nq
                      WHERE nq.user_id = np.user_id AND nq.type = 'report_reminder'
                        AND nq.payload @> jsonb_build_object('requirement_id', c.id, 'due_date', c.due_date, 'days_until', c.due_date - v_today));
END;
$$;

REVOKE EXECUTE ON FUNCTION public.queue_digests_and_report_reminders() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_job_id bigint;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'queue-digests-and-report-reminders';
  IF v_job_id IS NOT NULL THEN PERFORM cron.unschedule(v_job_id); END IF;
END $$;

SELECT cron.schedule(
  'queue-digests-and-report-reminders',
  '2 * * * *',
  $$SELECT public.queue_digests_and_report_reminders()$$
);
