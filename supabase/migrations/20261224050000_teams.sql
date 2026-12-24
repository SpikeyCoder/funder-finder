-- Teams that work: joining by accepting an emailed invitation.
--
-- Each team belongs to one person, its owner. org_members holds one row for
-- everyone else in it, so nobody is in two teams; the owner has no row, and
-- neither does someone on their own. The team-invite function does every
-- write, through the functions below.
--
-- org_members, invitations and project_access are empty in production
-- (checked 2026-12-24), so the new NOT NULL columns need no backfill.

-- ─── 1. Tables ──────────────────────────────────────────────────────────────

ALTER TABLE public.org_members
  ADD COLUMN team_owner uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  ADD CONSTRAINT org_members_user_id_key UNIQUE (user_id),
  ADD CONSTRAINT org_members_not_own_member CHECK (user_id <> team_owner);
DROP INDEX IF EXISTS public.idx_org_members_user;
CREATE INDEX idx_org_members_team_owner ON public.org_members (team_owner);

ALTER TABLE public.invitations
  ADD COLUMN team_owner uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  ADD COLUMN partner_org_name text,
  ADD COLUMN partner_type text;
CREATE UNIQUE INDEX invitations_one_pending ON public.invitations (team_owner, email) WHERE status = 'pending';
CREATE UNIQUE INDEX invitations_token_key ON public.invitations (token);

-- ─── 2. Who is in whose team, and what they may do ──────────────────────────

-- The owner of a person's team: themselves when they are in nobody else's, and
-- for an external partner, whose own work the team doesn't see.
CREATE OR REPLACE FUNCTION private.org_admin_id(_uid uuid)
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT team_owner FROM public.org_members
      WHERE user_id = _uid AND status = 'active' AND role <> 'partner'),
    _uid)
$$;

-- What someone may do with a project: 'owner', 'edit', 'view', or NULL for nothing.
CREATE FUNCTION private.project_permission(_project uuid, _uid uuid)
RETURNS text
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p.user_id = _uid THEN 'owner'
    WHEN private.org_admin_id(p.user_id) IS DISTINCT FROM coalesce(m.team_owner, _uid) THEN NULL
    WHEN m.role IS NULL OR m.role IN ('admin', 'editor') THEN 'edit'
    WHEN m.role = 'viewer' THEN 'view'
    ELSE (SELECT CASE WHEN a.permission = 'view' THEN 'view' ELSE 'edit' END
            FROM public.project_access a
           WHERE a.project_id = p.id AND a.user_id = _uid)
  END
  FROM public.projects p
  LEFT JOIN public.org_members m ON m.user_id = _uid AND m.status = 'active'
  WHERE p.id = _project
$$;
REVOKE EXECUTE ON FUNCTION private.project_permission(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.project_permission(uuid, uuid) TO service_role;

CREATE FUNCTION private.can_view_project(_project uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$ SELECT private.project_permission(_project, auth.uid()) IS NOT NULL $$;
REVOKE EXECUTE ON FUNCTION private.can_view_project(uuid) FROM PUBLIC;
-- anon too: the policies below run for a signed-out visitor, who gets false
GRANT EXECUTE ON FUNCTION private.can_view_project(uuid) TO anon, authenticated, service_role;

-- ─── 3. Row policies: a team reads its projects, and only functions write ───

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.org_members, public.project_access FROM anon, authenticated;
REVOKE ALL ON public.invitations FROM anon, authenticated;
DROP POLICY IF EXISTS org_members_insert ON public.org_members;
DROP POLICY IF EXISTS org_members_update ON public.org_members;
DROP POLICY IF EXISTS org_members_delete ON public.org_members;
DROP POLICY IF EXISTS project_access_insert ON public.project_access;
DROP POLICY IF EXISTS project_access_delete ON public.project_access;
DROP POLICY IF EXISTS invitations_insert ON public.invitations;
DROP POLICY IF EXISTS invitations_update ON public.invitations;
DROP POLICY IF EXISTS invitations_select ON public.invitations;

ALTER POLICY org_members_select ON public.org_members
  USING (user_id = (SELECT auth.uid())
         OR team_owner = (SELECT private.org_admin_id((SELECT auth.uid()))));

ALTER POLICY projects_select ON public.projects
  USING ((SELECT auth.uid()) = user_id OR private.can_view_project(id));

ALTER POLICY tracked_grants_select ON public.tracked_grants
  USING ((SELECT auth.uid()) = user_id OR private.can_view_project(project_id));

CREATE POLICY team_can_view_matches ON public.project_matches
  FOR SELECT TO authenticated USING (private.can_view_project(project_id));

CREATE POLICY team_can_view_tasks ON public.tasks
  FOR SELECT TO authenticated USING (private.can_view_project(project_id));

-- ─── 4. What the functions call, as service_role only ───────────────────────

CREATE FUNCTION public.project_permission(_project uuid, _uid uuid)
RETURNS TABLE (owner_id uuid, permission text)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p.user_id, private.project_permission(p.id, _uid) FROM public.projects p WHERE p.id = _project
$$;

-- The person with this address, if they can see the project: whom a task can be assigned to
CREATE FUNCTION public.project_member_by_email(_project uuid, _email text)
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.id FROM auth.users u
   WHERE lower(u.email) = lower(_email) AND private.project_permission(_project, u.id) IS NOT NULL
   LIMIT 1
$$;

-- After someone's place in a team changes: take back assigned projects that no
-- longer apply, and tasks from whoever can't see their project any more.
CREATE FUNCTION private.tidy_team_access(_uid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.project_access a USING public.projects p
   WHERE p.id = a.project_id AND (a.user_id = _uid OR p.user_id = _uid)
     AND NOT EXISTS (SELECT 1 FROM public.org_members m
                      WHERE m.user_id = a.user_id AND m.role = 'partner'
                        AND m.team_owner = private.org_admin_id(p.user_id));
  UPDATE public.tasks t SET assignee_user_id = NULL
   WHERE t.assignee_user_id IS NOT NULL
     AND (t.assignee_user_id = _uid
          OR t.project_id IN (SELECT id FROM public.projects WHERE user_id = _uid))
     AND private.project_permission(t.project_id, t.assignee_user_id) IS NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION private.tidy_team_access(uuid) FROM PUBLIC;

-- However someone leaves, including when the owner's account is deleted
CREATE FUNCTION private.tidy_after_leaving()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.tidy_team_access(OLD.user_id);
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION private.tidy_after_leaving() FROM PUBLIC;
CREATE TRIGGER org_members_tidy_after_leaving
  AFTER DELETE ON public.org_members
  FOR EACH ROW EXECUTE FUNCTION private.tidy_after_leaving();

-- Join the team an invitation is for. Returns 'joined', or why not.
CREATE FUNCTION public.accept_team_invitation(_token text, _uid uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_invite public.invitations;
BEGIN
  -- One membership change at a time, so two people can't join each other
  PERFORM pg_advisory_xact_lock(hashtext('team_membership'));
  SELECT * INTO v_invite FROM public.invitations WHERE token = _token AND status = 'pending' FOR UPDATE;
  IF v_invite.id IS NULL OR v_invite.expires_at < now()
     OR EXISTS (SELECT 1 FROM public.org_members WHERE user_id = v_invite.team_owner) THEN
    RETURN 'not_found';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users
                  WHERE id = _uid AND lower(email) = lower(v_invite.email) AND email_confirmed_at IS NOT NULL) THEN
    RETURN 'other_email';
  END IF;
  IF _uid = v_invite.team_owner OR EXISTS (SELECT 1 FROM public.org_members WHERE user_id = _uid) THEN
    RETURN 'in_a_team';
  END IF;
  IF EXISTS (SELECT 1 FROM public.org_members WHERE team_owner = _uid) THEN
    RETURN 'owns_a_team';
  END IF;

  INSERT INTO public.org_members (user_id, team_owner, role, status, invited_by, partner_org_name, partner_type)
  VALUES (_uid, v_invite.team_owner, v_invite.role, 'active', v_invite.invited_by,
          v_invite.partner_org_name, v_invite.partner_type);
  UPDATE public.invitations SET status = 'accepted', accepted_at = now() WHERE id = v_invite.id;
  -- Invitations to a team that is no longer one
  UPDATE public.invitations SET status = 'revoked' WHERE team_owner = _uid AND status = 'pending';
  RETURN 'joined';
END;
$$;

-- Take someone out of the team they are in: leaving, or removed by an admin of _team.
CREATE FUNCTION public.leave_team(_uid uuid, _team uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('team_membership'));
  DELETE FROM public.org_members WHERE user_id = _uid AND team_owner = _team;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.invitations SET status = 'revoked'
   WHERE team_owner = _team AND invited_by = _uid AND status = 'pending';
  RETURN true;
END;
$$;

-- Not to or from partner: that changes whose projects are shared, which the
-- person agreed to when they accepted.
CREATE FUNCTION public.change_team_role(_uid uuid, _team uuid, _role text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('team_membership'));
  UPDATE public.org_members SET role = _role, updated_at = now() WHERE user_id = _uid AND team_owner = _team AND role <> 'partner' AND _role <> 'partner';
  IF NOT FOUND THEN RETURN false; END IF;
  IF _role <> 'admin' THEN
    UPDATE public.invitations SET status = 'revoked'
     WHERE team_owner = _team AND invited_by = _uid AND status = 'pending';
  END IF;
  PERFORM private.tidy_team_access(_uid);
  RETURN true;
END;
$$;

-- Set which of the team's projects a partner can open: {"<project id>": "view" | "edit"}
CREATE FUNCTION public.set_partner_projects(_uid uuid, _team uuid, _access jsonb, _by uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('team_membership'));
  IF NOT EXISTS (SELECT 1 FROM public.org_members
                  WHERE user_id = _uid AND team_owner = _team AND role = 'partner') THEN
    RETURN false;
  END IF;
  DELETE FROM public.project_access WHERE user_id = _uid;
  INSERT INTO public.project_access (project_id, user_id, permission, granted_by)
  SELECT p.id, _uid, CASE WHEN a.value = 'edit' THEN 'edit' ELSE 'view' END, _by
    FROM jsonb_each_text(_access) a
    JOIN public.projects p ON p.id::text = a.key
   WHERE private.org_admin_id(p.user_id) = _team;
  PERFORM private.tidy_team_access(_uid);
  RETURN true;
END;
$$;

REVOKE EXECUTE ON FUNCTION
  public.project_permission(uuid, uuid),
  public.project_member_by_email(uuid, text),
  public.accept_team_invitation(text, uuid),
  public.leave_team(uuid, uuid),
  public.change_team_role(uuid, uuid, text),
  public.set_partner_projects(uuid, uuid, jsonb, uuid)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.project_permission(uuid, uuid),
  public.project_member_by_email(uuid, text),
  public.accept_team_invitation(text, uuid),
  public.leave_team(uuid, uuid),
  public.change_team_role(uuid, uuid, text),
  public.set_partner_projects(uuid, uuid, jsonb, uuid)
TO service_role;

-- Replaced by project_permission; nothing called it.
DROP FUNCTION IF EXISTS public.check_permission(uuid, uuid, text);
