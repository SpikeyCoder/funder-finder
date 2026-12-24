// What the caller may do with a project or a grant on it, for functions that
// use the service-role client. The rules are project_permission in Postgres.

export interface Access {
  /** Whose project it is. Grants, tasks and statuses on it are stored as theirs. */
  ownerId: string;
  projectId: string;
  canEdit: boolean;
}

/** The caller's access to a project, or null when they can't see it. */
// deno-lint-ignore no-explicit-any
export async function projectAccess(supabase: any, projectId: string, userId: string): Promise<Access | null> {
  const { data, error } = await supabase.rpc('project_permission', { _project: projectId, _uid: userId });
  if (error) throw error;
  const row = data?.[0];
  if (!row?.permission) return null;
  return { ownerId: row.owner_id, projectId, canEdit: row.permission !== 'view' };
}

/** The caller's access to a tracked grant, by its project. */
// deno-lint-ignore no-explicit-any
export async function grantAccess(supabase: any, grantId: string, userId: string): Promise<Access | null> {
  const { data, error } = await supabase.from('tracked_grants').select('project_id').eq('id', grantId).maybeSingle();
  if (error) throw error;
  return data ? await projectAccess(supabase, data.project_id, userId) : null;
}
