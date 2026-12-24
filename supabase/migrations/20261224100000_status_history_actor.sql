-- Status history says who changed a status, and no longer stops a status from
-- being deleted.
--
-- The Edge Functions update tracked_grants with the service role, where
-- auth.uid() is null, so they name the signed-in user in an x-acting-user
-- header. Only the service role's header counts.
CREATE OR REPLACE FUNCTION public.record_grant_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  actor uuid := auth.uid();
BEGIN
  IF actor IS NULL AND auth.role() = 'service_role' THEN
    actor := nullif(nullif(current_setting('request.headers', true), '')::json ->> 'x-acting-user', '')::uuid;
  END IF;
  INSERT INTO grant_status_history (tracked_grant_id, from_status_id, to_status_id, changed_by)
  VALUES (NEW.id, OLD.status_id, NEW.status_id, actor);
  RETURN NEW;
END;
$function$;

-- The history belongs to the grant: it outlives the account of a teammate who
-- changed a status, and a status its owner deletes.
ALTER TABLE public.grant_status_history
  ALTER COLUMN changed_by DROP NOT NULL,
  ALTER COLUMN to_status_id DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS grant_status_history_changed_by_fkey,
  ADD CONSTRAINT grant_status_history_changed_by_fkey
    FOREIGN KEY (changed_by) REFERENCES auth.users(id) ON DELETE SET NULL,
  DROP CONSTRAINT IF EXISTS grant_status_history_from_status_id_fkey,
  ADD CONSTRAINT grant_status_history_from_status_id_fkey
    FOREIGN KEY (from_status_id) REFERENCES public.pipeline_statuses(id) ON DELETE SET NULL,
  DROP CONSTRAINT IF EXISTS grant_status_history_to_status_id_fkey,
  ADD CONSTRAINT grant_status_history_to_status_id_fkey
    FOREIGN KEY (to_status_id) REFERENCES public.pipeline_statuses(id) ON DELETE SET NULL;
