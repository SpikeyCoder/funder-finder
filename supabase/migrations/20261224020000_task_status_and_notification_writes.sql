-- Tasks, status history and queued notifications are written by the Edge
-- Functions and triggers. The site itself reads them, and marks its
-- notifications read.
REVOKE INSERT, UPDATE ON public.tasks FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.grant_status_history FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.notification_queue FROM anon, authenticated;
GRANT UPDATE (read_at) ON public.notification_queue TO authenticated;

-- A tracked grant belongs to its owner's own project and has one of their own
-- statuses. The import page inserts these directly.
DROP POLICY IF EXISTS "Users can insert own tracked grants" ON public.tracked_grants;
CREATE POLICY "Users can insert own tracked grants"
  ON public.tracked_grants FOR INSERT
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND EXISTS (SELECT 1 FROM public.projects p WHERE p.id = project_id AND p.user_id = (SELECT auth.uid()))
    AND EXISTS (SELECT 1 FROM public.pipeline_statuses s WHERE s.id = status_id AND s.user_id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "Users can update own tracked grants" ON public.tracked_grants;
CREATE POLICY "Users can update own tracked grants"
  ON public.tracked_grants FOR UPDATE
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND EXISTS (SELECT 1 FROM public.projects p WHERE p.id = project_id AND p.user_id = (SELECT auth.uid()))
    AND EXISTS (SELECT 1 FROM public.pipeline_statuses s WHERE s.id = status_id AND s.user_id = (SELECT auth.uid()))
  );
