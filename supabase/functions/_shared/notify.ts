import { projectAccess } from "./project_access.ts";

// Queue an email about something a teammate did. process-notifications sends
// what is queued every hour, and the bell in the app shows it.

/** The boxes under "Team notifications" in Settings that are about a teammate's action. */
export type TeamNotification = 'task_assigned' | 'status_changed' | 'team_member_joined' | 'deadline_changed';

/**
 * Queue `type` for each of `userIds` who has this notification on. One still
 * waiting for the same `about` is replaced, so quick changes make one email.
 * Never throws: what the person did is already saved.
 */
export async function notify(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userIds: string[],
  setting: TeamNotification,
  type: string,
  about: Record<string, string>,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    const { data: prefs, error } = await supabase
      .from('notification_preferences')
      .select('user_id, email_enabled, team_notifications')
      .in('user_id', userIds);
    if (error) throw error;
    for (const pref of prefs) {
      if (!pref.email_enabled || pref.team_notifications?.[setting] === false) continue;
      const { data, error: userError } = await supabase.auth.admin.getUserById(pref.user_id);
      if (userError) throw userError;
      if (!data.user.email) continue;
      const { error: replaceError } = await supabase
        .from('notification_queue').delete()
        .eq('user_id', pref.user_id).eq('type', type).is('sent_at', null).contains('payload', about);
      if (replaceError) throw replaceError;
      const { error: queueError } = await supabase
        .from('notification_queue')
        .insert({ user_id: pref.user_id, email: data.user.email, type, payload: { ...payload, ...about } });
      if (queueError) throw queueError;
    }
  } catch (err) {
    console.error(`notify: ${type} not queued:`, err);
  }
}

/** The address of whoever did it, for the email's text. */
// deno-lint-ignore no-explicit-any
export async function actorEmail(supabase: any, userId: string): Promise<string> {
  const { data } = await supabase.auth.admin.getUserById(userId);
  return data?.user?.email || 'A teammate';
}

/**
 * What to say in a queued email now, or null when it is no longer true: the task
 * or requirement is done, deleted, due another day or someone else's, or the grant
 * has changed again.
 */
export async function currentPayload(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  // deno-lint-ignore no-explicit-any
  { type, user_id, email, payload }: { type: string; user_id: string | null; email: string; payload: any },
): Promise<Record<string, unknown> | null> {
  if (type === 'task_assignment') {
    const { data: task, error } = await supabase
      .from('tasks').select('title, due_date, status, assignee_user_id').eq('id', payload.task_id).maybeSingle();
    if (error) throw error;
    if (!task || task.status === 'done' || task.assignee_user_id !== user_id) return null;
    return { ...payload, task_title: task.title, due_date: task.due_date };
  }
  if (type === 'address_reminder') {
    const { data: by, error } = await supabase
      .rpc('address_reminder_from', { _task: payload.task_id, _email: email, _due: payload.due_date });
    if (error) throw error;
    return by ? { ...payload, by } : null;
  }
  if (type === 'task_reminder') {
    const { data: task, error } = await supabase
      .from('tasks').select('title, due_date, status, project_id, user_id, assignee_user_id')
      .eq('id', payload.task_id).maybeSingle();
    if (error) throw error;
    if (!task || task.status === 'done' || task.due_date !== payload.due_date) return null;
    if (!user_id || ![task.user_id, task.assignee_user_id].includes(user_id)) return null;
    if (!await projectAccess(supabase, task.project_id, user_id)) return null;
    return { ...payload, task_title: task.title };
  }
  if (type === 'grant_changed') {
    const { data: grant, error } = await supabase
      .from('tracked_grants').select('deadline, pipeline_statuses(name)').eq('id', payload.grant_id).maybeSingle();
    if (error) throw error;
    const value = payload.field === 'status' ? grant?.pipeline_statuses?.name : grant?.deadline;
    return grant && value === payload.value ? payload : null;
  }
  if (type === 'report_reminder') {
    const { data: requirement, error } = await supabase
      .from('compliance_requirements').select('title, due_date, status, project_id')
      .eq('id', payload.requirement_id).eq('user_id', user_id).maybeSingle();
    if (error) throw error;
    if (!requirement || ['submitted', 'approved'].includes(requirement.status) || requirement.due_date !== payload.due_date) return null;
    if (!await projectAccess(supabase, requirement.project_id, user_id!)) return null;
    return { ...payload, report_title: requirement.title };
  }
  return payload;
}
