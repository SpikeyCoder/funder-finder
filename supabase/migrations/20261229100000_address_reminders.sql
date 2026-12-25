-- Reminders by address: a task can be given to someone who can't open its
-- project, such as a partner on the team who wasn't given it. check-deadlines
-- was to queue these, and nothing calls it.

-- Who gave the task to its address, for the email to say. Set by grant-tasks;
-- unknown for tasks given before, which get no reminder.
ALTER TABLE public.tasks ADD COLUMN assigned_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
CREATE INDEX idx_tasks_assigned_by ON public.tasks (assigned_by);

-- The mailbox an address belongs to, whichever way it is written: a+tag@ is
-- a@, and Gmail ignores dots
CREATE FUNCTION private.mailbox(_email text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN domain IN ('gmail.com', 'googlemail.com') THEN replace(name, '.', '') || '@gmail.com'
              ELSE name || '@' || domain END
    FROM (SELECT regexp_replace(split_part(lower(_email), '@', 1), '(.)\+.*$', '\1') AS name,
                 split_part(lower(_email), '@', 2) AS domain) e
$$;
REVOKE EXECUTE ON FUNCTION private.mailbox(text) FROM PUBLIC;

-- Who a task's reminder to an address comes from, or null when it gets none:
-- the task is done, due another day or someone else's now, whoever gave it can
-- no longer edit the project, or the address is an account's that can open the
-- project (it has its own reminders) or has emails turned off.
CREATE FUNCTION public.address_reminder_from(_task uuid, _email text, _due date)
RETURNS text
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT a.email
    FROM public.tasks t
    JOIN auth.users a ON a.id = t.assigned_by
   WHERE t.id = _task AND lower(t.assignee_email) = lower(_email) AND t.due_date = _due
     AND t.status <> 'done' AND t.assignee_user_id IS NULL AND NOT t.assignee_was_teammate
     AND private.project_permission(t.project_id, t.assigned_by) IN ('owner', 'edit')
     AND NOT EXISTS (
       SELECT 1 FROM auth.users u
         LEFT JOIN public.notification_preferences np ON np.user_id = u.id
        WHERE (private.mailbox(u.email) = private.mailbox(_email) AND NOT np.email_enabled)
           OR (lower(u.email) = lower(_email) AND private.project_permission(t.project_id, u.id) IS NOT NULL))
$$;
REVOKE EXECUTE ON FUNCTION public.address_reminder_from(uuid, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.address_reminder_from(uuid, text, date) TO service_role;

-- 3 days and 1 day before. In a day, a mailbox gets one from each person, for
-- their task due first, and 3 in all; one person's tasks remind 10 mailboxes.
CREATE FUNCTION public.queue_address_reminders()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  DELETE FROM public.notification_queue
   WHERE type = 'address_reminder' AND created_at < now() - interval '30 days';

  WITH today AS (
    SELECT (now() AT TIME ZONE 'utc')::date AS day
  ), queued AS (
    SELECT private.mailbox(q.email) AS mailbox, q.payload ->> 'assigned_by' AS assigned_by
      FROM public.notification_queue q, today
     WHERE q.type = 'address_reminder' AND q.created_at >= today.day::timestamp AT TIME ZONE 'utc'
  ), due AS (
    SELECT DISTINCT ON (m.mailbox, t.assigned_by)
           t.id, t.assignee_email AS email, m.mailbox, t.assigned_by, t.due_date, t.due_date - today.day AS days_until,
           (SELECT count(*) FROM queued q WHERE q.mailbox = m.mailbox) AS had
      FROM public.tasks t
     CROSS JOIN today
     CROSS JOIN LATERAL (SELECT private.mailbox(t.assignee_email) AS mailbox) m
     WHERE t.due_date IN (today.day + 1, today.day + 3)
       AND public.address_reminder_from(t.id, t.assignee_email, t.due_date) IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM queued q WHERE q.mailbox = m.mailbox AND q.assigned_by = t.assigned_by::text)
     ORDER BY m.mailbox, t.assigned_by, t.due_date, t.id
  ), of_person AS (
    SELECT due.*,
           row_number() OVER (PARTITION BY due.assigned_by ORDER BY due.due_date, due.id)
             + (SELECT count(*) FROM queued q WHERE q.assigned_by = due.assigned_by::text) AS nth
      FROM due WHERE due.had < 3
  ), of_mailbox AS (
    -- Only those within their person's limit count towards the mailbox's
    SELECT p.*, row_number() OVER (PARTITION BY p.mailbox ORDER BY p.due_date, p.id) + p.had AS nth_there
      FROM of_person p WHERE p.nth <= 10
  )
  INSERT INTO public.notification_queue (email, type, payload, scheduled_for)
  SELECT email, 'address_reminder',
         jsonb_build_object('task_id', id, 'assigned_by', assigned_by, 'due_date', due_date, 'days_until', days_until),
         now()
    FROM of_mailbox
   WHERE nth_there <= 3;
$$;
REVOKE EXECUTE ON FUNCTION public.queue_address_reminders() FROM PUBLIC, anon, authenticated;

-- Before process-notifications sends at five past
SELECT cron.schedule(
  'queue-address-reminders',
  '3 * * * *',
  $$SELECT public.queue_address_reminders()$$
);

NOTIFY pgrst, 'reload schema';
