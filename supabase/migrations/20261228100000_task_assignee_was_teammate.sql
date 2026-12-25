-- Reminders by address are for people who can't open the project. A task keeps
-- its assignee's address when they no longer can, so note that the address was
-- a teammate's until the task is given to someone else.
ALTER TABLE public.tasks ADD COLUMN assignee_was_teammate boolean NOT NULL DEFAULT false;

CREATE FUNCTION private.note_task_assignee()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.assignee_user_id IS NOT NULL OR lower(NEW.assignee_email) IS DISTINCT FROM lower(OLD.assignee_email) THEN
    NEW.assignee_was_teammate := false;
  ELSIF OLD.assignee_user_id IS NOT NULL THEN
    NEW.assignee_was_teammate := true;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION private.note_task_assignee() FROM PUBLIC;

CREATE TRIGGER tasks_note_assignee
  BEFORE UPDATE OF assignee_user_id, assignee_email ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION private.note_task_assignee();

-- A task can be given to an address before its owner joins the team. Once they
-- can open the project, it is theirs, as if it had been given to them then.
-- Nobody is in a team in production yet (checked 2026-12-25), so there is
-- nothing to link now.
CREATE FUNCTION private.link_tasks_to_teammate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.tasks t SET assignee_user_id = u.id
    FROM auth.users u, public.projects p
   WHERE p.id = t.project_id
     AND t.assignee_user_id IS NULL
     AND lower(t.assignee_email) = lower(u.email)
     -- Their tasks in the team's projects, and the team's in theirs
     AND (u.id = NEW.user_id OR p.user_id = NEW.user_id)
     AND private.project_permission(p.id, u.id) IS NOT NULL;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION private.link_tasks_to_teammate() FROM PUBLIC;

CREATE TRIGGER org_members_link_tasks
  AFTER INSERT ON public.org_members
  FOR EACH ROW EXECUTE FUNCTION private.link_tasks_to_teammate();
CREATE TRIGGER project_access_link_tasks
  AFTER INSERT ON public.project_access
  FOR EACH ROW EXECUTE FUNCTION private.link_tasks_to_teammate();
