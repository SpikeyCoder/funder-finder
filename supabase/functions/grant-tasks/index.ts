// Phase 3B: Task Management CRUD Edge Function.
// Auth: see _shared/auth.ts. Reads run as the caller; writes use the
// service-role client filtered by user_id.

import { authFromRequest, adminClient, statusForAuthError, userClient } from "../_shared/auth.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { isEmailAddress } from "../_shared/email_text.ts";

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
        const { data: tasks, error } = await userClient(token)
          .from('tasks')
          .select('*, tracked_grants(funder_name, grant_title, deadline), projects(name)')
          .or(`user_id.eq.${userId},assignee_user_id.eq.${userId}`)
          .order('due_date', { ascending: true, nullsFirst: false });
        if (error) return errorResponse(req, error.message, 500);
        const now = new Date();
        const today = now.toISOString().split('T')[0];
        const weekEnd = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const grouped = {
          overdue: (tasks || []).filter((t: any) => t.is_overdue && t.status !== 'done'),
          today: (tasks || []).filter((t: any) => t.due_date === today && t.status !== 'done' && !t.is_overdue),
          this_week: (tasks || []).filter((t: any) => t.due_date && t.due_date > today && t.due_date <= weekEnd && t.status !== 'done'),
          later: (tasks || []).filter((t: any) => t.due_date && t.due_date > weekEnd && t.status !== 'done'),
          no_date: (tasks || []).filter((t: any) => !t.due_date && t.status !== 'done'),
          completed: (tasks || []).filter((t: any) => t.status === 'done'),
        };
        return jsonResponse(req, grouped);
      }
      if (grantId) {
        const { data: tasks, error } = await userClient(token)
          .from('tasks')
          .select('*')
          .eq('tracked_grant_id', grantId)
          .order('is_overdue', { ascending: false })
          .order('due_date', { ascending: true, nullsFirst: false });
        if (error) return errorResponse(req, error.message, 500);
        return jsonResponse(req, tasks || []);
      }
      return errorResponse(req, 'grant_id or my_tasks=true required');
    }

    if (req.method === 'POST') {
      const body = await req.json();
      const { tracked_grant_id, title, description, assignee_email, due_date } = body;
      if (!tracked_grant_id || !title) return errorResponse(req, 'tracked_grant_id and title are required');
      const problem = taskProblem(title, assignee_email);
      if (problem) return errorResponse(req, problem);
      const { data: grant } = await supabase
        .from('tracked_grants')
        .select('user_id, project_id')
        .eq('id', tracked_grant_id)
        .single();
      if (!grant || (grant as any).user_id !== userId) return errorResponse(req, 'Grant not found or not owned by user', 403);
      let assigneeUserId: string | null = null;
      if (assignee_email) {
        const { data: assigneeUser } = await supabase
          .from('user_profiles')
          .select('user_id')
          .eq('email', assignee_email)
          .single();
        if (assigneeUser) assigneeUserId = (assigneeUser as any).user_id;
      }
      const { data: task, error } = await supabase.from('tasks').insert({
        tracked_grant_id,
        project_id: (grant as any).project_id,
        user_id: userId,
        title,
        description: description || null,
        assignee_email: assignee_email || null,
        assignee_user_id: assigneeUserId,
        due_date: due_date || null,
        status: 'todo',
      }).select().single();
      if (error) return errorResponse(req, error.message, 500);
      return jsonResponse(req, task, 201);
    }

    if (req.method === 'PUT') {
      const body = await req.json();
      const taskId = body.id || url.searchParams.get('task_id');
      if (!taskId) return errorResponse(req, 'Task ID required');
      const problem = taskProblem(body.title, body.assignee_email);
      if (problem) return errorResponse(req, problem);
      const updates: any = {};
      if (body.title !== undefined) updates.title = body.title;
      if (body.description !== undefined) updates.description = body.description;
      if (body.assignee_email !== undefined) {
        updates.assignee_email = body.assignee_email || null;
        if (body.assignee_email) {
          const { data: assigneeUser } = await supabase
            .from('user_profiles')
            .select('user_id')
            .eq('email', body.assignee_email)
            .single();
          updates.assignee_user_id = (assigneeUser as any)?.user_id || null;
        } else {
          updates.assignee_user_id = null;
        }
      }
      if (body.due_date !== undefined) updates.due_date = body.due_date || null;
      if (body.status !== undefined) updates.status = body.status;
      const { data: task, error } = await supabase
        .from('tasks')
        .update(updates)
        .eq('id', taskId)
        .or(`user_id.eq.${userId},assignee_user_id.eq.${userId}`)
        .select()
        .single();
      if (error) return errorResponse(req, error.message, 500);
      if (!task) return errorResponse(req, 'Task not found', 404);
      return jsonResponse(req, task);
    }

    if (req.method === 'DELETE') {
      const taskId = url.searchParams.get('task_id');
      if (!taskId) return errorResponse(req, 'Task ID required');
      const { error } = await supabase.from('tasks').delete().eq('id', taskId).eq('user_id', userId);
      if (error) return errorResponse(req, error.message, 500);
      return jsonResponse(req, { success: true });
    }

    return errorResponse(req, 'Method not allowed', 405);
  } catch (err: any) {
    console.error('grant-tasks error:', err);
    const msg = err?.message || 'Internal server error';
    return errorResponse(req, msg, statusForAuthError(msg));
  }
});
