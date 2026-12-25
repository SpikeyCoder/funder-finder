import { sanitiseError } from '../_shared/errors.ts';
// Phase 4: Compliance requirement CRUD
// MIGRATED TO LOCAL JWT AUTH: Uses auth.ts (local JWT decode + service-role client)
import { allRows, soonestDue } from "../_shared/all_rows.ts";
import { authFromRequest, adminClient, userClient } from "../_shared/auth.ts";

import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { grantAccess, projectAccess } from "../_shared/project_access.ts";

const CORS_OPTS = { methods: "GET, POST, PUT, DELETE, OPTIONS" } as const;
function CORS(req: Request | null = null): Record<string, string> {
  return _corsHeaders(req?.headers.get("origin") ?? null, CORS_OPTS);
}

function json(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS(req), 'Content-Type': 'application/json' } });
}

/** A refusal when the caller can't change this requirement, as for a task. */
// deno-lint-ignore no-explicit-any
async function refusal(req: Request, supabase: any, id: string, userId: string): Promise<Response | null> {
  const { data, error } = await supabase
    .from('compliance_requirements').select('project_id').eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  const access = data && await projectAccess(supabase, data.project_id, userId);
  if (!access) return json(req, { error: 'Requirement not found' }, 404);
  return access.canEdit ? null : json(req, { error: "You can't edit this project" }, 403);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS(req) });

  try {
    const { userId, token } = await authFromRequest(req);
    const supabase = adminClient();

    const url = new URL(req.url);

    if (req.method === 'GET') {
      const grantId = url.searchParams.get('grant_id');
      const projectId = url.searchParams.get('project_id');

      let query = userClient(token).from('compliance_requirements').select('*').eq('user_id', userId);
      if (grantId) query = query.eq('tracked_grant_id', grantId);
      if (projectId) query = query.eq('project_id', projectId);

      const { data, error } = await allRows(query);
      if (error) throw error;

      // Mark overdue items: late from the day after it was due
      const today = new Date().toISOString().slice(0, 10);
      const enriched = data.sort(soonestDue).map(r => ({
        ...r,
        is_overdue: r.due_date && r.due_date < today && !['submitted', 'approved'].includes(r.status),
      }));

      return json(req, enriched);
    }

    if (req.method === 'POST') {
      const body = await req.json();
      // WA-2026-05-23-12: explicit column allowlist on insert. Previously
      // `{ ...body, user_id: userId }` let callers set any column that
      // exists today or is added tomorrow (audit columns, internal flags,
      // org_id, etc.). user_id was correctly hardcoded but other restricted
      // fields were attacker-controllable on schema drift.
      const allowed = pickAllowedInsert(body);
      if (!allowed.title) {
        return json(req, { error: 'title required' }, 400);
      }
      if (!allowed.tracked_grant_id) {
        return json(req, { error: 'tracked_grant_id required' }, 400);
      }
      const access = await grantAccess(supabase, allowed.tracked_grant_id, userId);
      if (!access) return json(req, { error: 'Grant not found' }, 404);
      if (!access.canEdit) return json(req, { error: "You can't edit this project" }, 403);
      const { data, error } = await supabase
        .from('compliance_requirements')
        .insert({ ...allowed, project_id: access.projectId, user_id: userId })
        .select()
        .single();
      if (error) throw error;
      return json(req, data, 201);
    }

    if (req.method === 'PUT') {
      const { id, ...updates } = await req.json();
      if (!id) return json(req, { error: 'id required' }, 400);
      const refused = await refusal(req, supabase, id, userId);
      if (refused) return refused;

      // WA-2026-05-23-12: explicit column allowlist on update.
      const safeUpdates = pickAllowedUpdate(updates);
      if (safeUpdates.status === 'submitted' || safeUpdates.status === 'approved') {
        safeUpdates.completed_at = new Date().toISOString();
      }
      safeUpdates.updated_at = new Date().toISOString();

      const { data, error } = await supabase
        .from('compliance_requirements')
        .update(safeUpdates)
        .eq('id', id)
        .eq('user_id', userId)
        .select()
        .single();
      if (error) throw error;
      return json(req, data);
    }

    if (req.method === 'DELETE') {
      const id = url.searchParams.get('id');
      if (!id) return json(req, { error: 'id required' }, 400);
      const refused = await refusal(req, supabase, id, userId);
      if (refused) return refused;
      const { error } = await supabase.from('compliance_requirements').delete().eq('id', id).eq('user_id', userId);
      if (error) throw error;
      return json(req, { success: true });
    }

    return json(req, { error: 'Method not allowed' }, 405);
  } catch (err: any) {
    const status = err.message?.includes('Unauthorized') || err.message?.includes('JWT') ? 401 : 500;
    if (status === 401) return json(req, { error: err.message }, status);
    return json(req, { error: sanitiseError(err, 'Internal server error') }, status);
  }
});

// WA-2026-05-23-12: column allowlists for compliance_requirements.
// Allowlist matches the live compliance_requirements schema (tracked_grant_id,
// title, type, ...). The previous list referenced legacy column names
// (requirement_text/category/grant_id) that no longer exist, which silently
// dropped every field and broke requirement creation.
type ComplianceDeliverable = { id: string; text: string; done: boolean };
type ComplianceAttachment = { name: string; url?: string | null; uploaded_at?: string };
type ComplianceUpdate = {
  title?: string;
  type?: string | null;
  description?: string | null;
  due_date?: string | null;
  status?: string | null;
  assignee_email?: string | null;
  // FM-IC-RPT-002: structured deliverables checklist + persisted attachments
  deliverables?: ComplianceDeliverable[];
  attachments?: ComplianceAttachment[];
  completed_at?: string;
  updated_at?: string;
};
// A requirement stays on the grant it was added to; its project is the grant's.
type ComplianceInsert = ComplianceUpdate & { tracked_grant_id?: string | null };

const SHARED_KEYS: (keyof ComplianceUpdate)[] = [
  'title', 'type', 'description', 'due_date', 'status', 'assignee_email',
  'deliverables', 'attachments',
];
const INSERT_KEYS: (keyof ComplianceInsert)[] = ['tracked_grant_id', ...SHARED_KEYS];
const UPDATE_KEYS: (keyof ComplianceUpdate)[] = [...SHARED_KEYS, 'completed_at', 'updated_at'];

function pickAllowedInsert(body: Record<string, unknown>): ComplianceInsert {
  const out: ComplianceInsert = {};
  for (const k of INSERT_KEYS) {
    if (k in body) (out as any)[k] = (body as any)[k];
  }
  return out;
}

function pickAllowedUpdate(body: Record<string, unknown>): ComplianceUpdate {
  const out: ComplianceUpdate = {};
  for (const k of UPDATE_KEYS) {
    if (k in body) (out as any)[k] = (body as any)[k];
  }
  return out;
}
