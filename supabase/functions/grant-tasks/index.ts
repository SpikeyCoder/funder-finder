// Phase 3B: Task Management CRUD Edge Function.
// Auth: see _shared/auth.ts. Reads run as the caller; writes use the
// service-role client once the caller's access to the project is checked.

import { allRows, soonestDue } from "../_shared/all_rows.ts";
import { authFromRequest, adminClient, statusForAuthError, userClient } from "../_shared/auth.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { sanitiseError } from "../_shared/errors.ts";
import { isEmailAddress } from "../_shared/email_text.ts";
import { actorEmail, notify } from "../_shared/notify.ts";
import { grantAccess, projectAccess } from "../_shared/project_access.ts";

const CORS_HEADERS_OPTS = { methods: "GET, POST, PUT, DELETE, OPTIONS" } as const;
function CORS_HEADERS(req: Request | null = null): Record<string, string> {
  return _corsHeaders(req?.headers.get("origin") ?? null, CORS_HEADERS_OPTS);
}

function jsonResponse(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS(req), 'Content-Type': 'application/json' },
  });
}

function errorResponse(req: Request, message: string, status = 400) {
  return jsonResponse(req, { error: message }, status);
}

// What is wrong with a task's title or assignee, if anything
function taskProblem(title: unknown, assigneeEmail: unknown): string | null {
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 300)) {
    return 'A task needs a title of at most 300 characters';
  }
  if (assigneeEmail && !isEmailAddress(assigneeEmail)) return 'Assign the task to one email address';
  return null;
}

// The account behind an assignee's address, when it can see the project
async function assigneeId(supabase: any, projectId: string, email: unknown): Promise<string | null> {
  if (!email) return null;
  const { data, error } = await supabase.rpc('project_member_by_email', { _project: projectId, _email: email });
  if (error) throw error;
  return data;
}

// Tell whoever a task was just given to, unless they gave it to themselves
async function notifyAssignee(supabase: any, task: any, previous: string | null, userId: string): Promise<void> {
  const assignee = task.assignee_user_id;
  if (!assignee || assignee === previous || assignee === userId) return;
  await notify(supabase, [assignee], 'task_assigned', 'task_assignment', { task_id: task.id }, {
    task_title: task.title,
    due_date: task.due_date,
    by: await actorEmail(supabase, userId),
    link: 'https://fundermatch.org/tasks',
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS(req) });
  try {
    const { userId, token } = await authFromRequest(req);
    const supabase = adminClient();
    const url = new URL(req.url);

    if (req.method === 'GET') {
      const grantId = url.searchParams.get('grant_id');
      const myTasks = url.searchParams.get('my_tasks') === 'true';
      if (myTasks) {
        const { data: tasks, error } = await allRows(userClient(token)
          .from('tasks')
          .select('*, tracked_grants(funder_name, grant_title, deadline), projects(name)')
          .or(`user_id.eq.${userId},assignee_user_id.eq.${userId}`));
        if (error) return errorResponse(req, sanitiseError(error), 500);
        tasks.sort(soonestDue);
        const now = new Date();
        const today = now.toISOString().split('T')[0];
        const weekEnd = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const grouped = {
          overdue: tasks.filter((t: any) => t.is_overdue && t.status !== 'done'),
          today: tasks.filter((t: any) => t.due_date === today && t.status !== 'done' && !t.is_overdue),
          this_week: tasks.filter((t: any) => t.due_date && t.due_date > today && t.due_date <= weekEnd && t.status !== 'done'),
          later: tasks.filter((t: any) => t.due_date && t.due_date > weekEnd && t.status !== 'done'),
          no_date: tasks.filter((t: any) => !t.due_date && t.status !== 'done'),
          completed: tasks.filter((t: any) => t.status === 'done'),
        };
        return jsonResponse(req, grouped);
      }
      if (grantId) {
        const { data: tasks, error } = await allRows(userClient(token)
          .from('tasks')
          .select('*')
          .eq('tracked_grant_id', grantId));
        if (error) return errorResponse(req, sanitiseError(error), 500);
        tasks.sort((a, b) => Number(b.is_overdue) - Number(a.is_overdue) || soonestDue(a, b));
        return jsonResponse(req, tasks);
      }
      return errorResponse(req, 'grant_id or my_tasks=true required');
    }

    if (req.method === 'POST') {
      const body = await req.json();
      const { tracked_grant_id, title, description, assignee_email, due_date } = body;
      if (!tracked_grant_id || !title) return errorResponse(req, 'tracked_grant_id and title are required');
      const problem = taskProblem(title, assignee_email);
      if (problem) return errorResponse(req, problem);
      const access = await grantAccess(supabase, tracked_grant_id, userId);
      if (!access?.canEdit) return errorResponse(req, "You can't edit this project", 403);
      const { data: task, error } = await supabase.from('tasks').insert({
        tracked_grant_id,
        project_id: access.projectId,
        user_id: access.ownerId,
        title,
        description: description || null,
        assignee_email: assignee_email || null,
        assignee_user_id: await assigneeId(supabase, access.projectId, assignee_email),
        assigned_by: assignee_email ? userId : null,
        due_date: due_date || null,
        status: 'todo',
      }).select().single();
      if (error) return errorResponse(req, sanitiseError(error), 500);
      await notifyAssignee(supabase, task, null, userId);
      return jsonResponse(req, task, 201);
    }

    if (req.method === 'PUT') {
      const body = await req.json();
      const taskId = body.id || url.searchParams.get('task_id');
      if (!taskId) return errorResponse(req, 'Task ID required');
      const problem = taskProblem(body.title, body.assignee_email);
      if (problem) return errorResponse(req, problem);
      const { data: existing, error: existingError } = await supabase
        .from('tasks').select('project_id, assignee_user_id, assignee_email, assigned_by').eq('id', taskId).maybeSingle();
      if (existingError) return errorResponse(req, sanitiseError(existingError), 500);
      const access = existing && await projectAccess(supabase, existing.project_id, userId);
      if (!access) return errorResponse(req, 'Task not found', 404);
      // Someone who only views the project can still finish a task assigned to them
      if (!access.canEdit && (existing.assignee_user_id !== userId || Object.keys(body).some((k) => k !== 'id' && k !== 'status'))) {
        return errorResponse(req, "You can't edit this project", 403);
      }
      const updates: any = {};
      if (body.title !== undefined) updates.title = body.title;
      if (body.description !== undefined) updates.description = body.description;
      if (body.assignee_email !== undefined) {
        updates.assignee_email = body.assignee_email || null;
        updates.assignee_user_id = await assigneeId(supabase, access.projectId, body.assignee_email);
        const same = body.assignee_email?.toLowerCase() === existing.assignee_email?.toLowerCase();
        updates.assigned_by = !body.assignee_email ? null : same && existing.assigned_by || userId;
      }
      if (body.due_date !== undefined) updates.due_date = body.due_date || null;
      if (body.status !== undefined) updates.status = body.status;
      const { data: task, error } = await supabase
        .from('tasks')
        .update(updates)
        .eq('id', taskId)
        .select()
        .single();
      if (error) return errorResponse(req, sanitiseError(error), 500);
      if (!task) return errorResponse(req, 'Task not found', 404);
      await notifyAssignee(supabase, task, existing.assignee_user_id, userId);
      return jsonResponse(req, task);
    }

    if (req.method === 'DELETE') {
      const taskId = url.searchParams.get('task_id');
      if (!taskId) return errorResponse(req, 'Task ID required');
      const { data: existing, error: existingError } = await supabase
        .from('tasks').select('project_id').eq('id', taskId).maybeSingle();
      if (existingError) return errorResponse(req, sanitiseError(existingError), 500);
      const access = existing && await projectAccess(supabase, existing.project_id, userId);
      if (!access) return errorResponse(req, 'Task not found', 404);
      if (!access.canEdit) return errorResponse(req, "You can't edit this project", 403);
      const { error } = await supabase.from('tasks').delete().eq('id', taskId);
      if (error) return errorResponse(req, sanitiseError(error), 500);
      return jsonResponse(req, { success: true });
    }

    return errorResponse(req, 'Method not allowed', 405);
  } catch (err: any) {
    console.error('grant-tasks error:', err);
    const msg = err?.message || 'Internal server error';
    const status = statusForAuthError(msg);
    return errorResponse(req, status === 401 ? msg : sanitiseError(err), status);
  }
});
