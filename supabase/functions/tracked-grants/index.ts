// Phase 3A: Tracked Grants CRUD Edge Function
// Auth: see _shared/auth.ts -- decodes JWT payload locally and queries via
// service-role client filtered by user_id. Replaces the supabase.auth.getUser()
// flow that was unreliable in the Edge runtime.

import { authFromRequest, adminClient, statusForAuthError, userClient } from "../_shared/auth.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { sanitiseError } from "../_shared/errors.ts";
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

function errorResponse(req: Request, message: string, status = 400, extra: Record<string, unknown> = {}) {
  return jsonResponse(req, { error: message, ...extra }, status);
}

/**
 * Fire-and-forget: look up the funder's grant page URL and call
 * fetch-grant-deadline to auto-populate the deadline on a newly
 * tracked grant. Does NOT block the HTTP response.
 */
function fireAndForgetDeadlineFetch(
  supabase: ReturnType<typeof adminClient>,
  insertedGrant: { id: string; funder_ein?: string | null; funder_name?: string; grant_url?: string | null },
) {
  (async () => {
    try {
      // Look up the funder's grant page URL
      const { data: funder } = await supabase
        .from('funders')
        .select('apply_url, discovered_apply_url, programs_url, website')
        .eq('ein', insertedGrant.funder_ein)
        .single();

      const scrapeUrl = funder?.apply_url || funder?.discovered_apply_url || funder?.programs_url || funder?.website;
      if (!scrapeUrl) return;

      // Call fetch-grant-deadline
      const resp = await fetch(
        `${Deno.env.get('SUPABASE_URL')}/functions/v1/fetch-grant-deadline`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: JSON.stringify({ url: scrapeUrl, funder_name: insertedGrant.funder_name }),
        }
      );

      if (resp.ok) {
        const result = await resp.json();
        if (result.deadline) {
          await supabase
            .from('tracked_grants')
            .update({
              deadline: result.deadline,
              grant_url: insertedGrant.grant_url || scrapeUrl,
              deadline_source: 'auto-scraped',
              deadline_confidence: result.confidence || 'medium',
              deadline_last_checked: new Date().toISOString(),
            })
            .eq('id', insertedGrant.id);
        }
      }
    } catch (err) {
      console.error('[tracked-grants] auto-deadline-fetch failed:', err);
    }
  })();
}

/**
 * Fire-and-forget: trigger on-demand website lookup for a funder by EIN.
 * Calls the lookup-funder-website edge function internally.
 * Non-blocking — errors are logged but never surface to the caller.
 */
function fireAndForgetWebsiteLookup(funderEin: string): void {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) return;

  const url = `${supabaseUrl}/functions/v1/lookup-funder-website`;
  fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
    },
    body: JSON.stringify({ funder_ein: funderEin }),
  })
    .then((res) => {
      if (!res.ok) {
        res.text().then((t) =>
          console.error('[tracked-grants] website lookup non-fatal error:', res.status, t.slice(0, 200)),
        );
      } else {
        console.log('[tracked-grants] website lookup triggered for EIN:', funderEin);
      }
    })
    .catch((err) => {
      console.error('[tracked-grants] website lookup fire-and-forget error:', err);
    });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS(req) });
  }

  let stage = 'init';
  try {
    stage = 'auth';
    const { userId, token } = await authFromRequest(req);
    const supabase = adminClient();
    const url = new URL(req.url);

    // FM-2026-07-29-05: the "best-effort seed" RPC call that used to sit here is
    // gone. It fired on EVERY request — before the method branch, so on every
    // GET, POST and export — and it never actually seeded anyone:
    // on_auth_user_created_pipeline is attached to auth.users and enabled, so
    // statuses exist from signup, and a check on 2026-07-29 found all 16 users
    // already covered with none missing. It was one wasted database round-trip
    // per request.
    //
    // Removing it also lets `authenticated` lose EXECUTE on
    // public.seed_pipeline_statuses (migration 20260729080000), which clears
    // Supabase advisor lint 0029 and eliminates the write-side IDOR surface
    // rather than merely guarding it.
    //
    // If a user ever does reach here with no statuses, the pipeline UI renders
    // empty rather than erroring, and the function remains callable by
    // service_role for a manual backfill.

    if (req.method === 'GET') {
      stage = 'get';
      const isExport = url.searchParams.get('export') === 'true';
      const projectId = url.searchParams.get('project_id');
      const grantId = url.searchParams.get('grant_id');

      if (grantId) {
        stage = 'get_one';
        if (!await grantAccess(supabase, grantId, userId)) return errorResponse(req, 'Grant not found', 404);
        const { data: grant, error } = await supabase
          .from('tracked_grants')
          .select('*, pipeline_statuses(name, slug, color, is_terminal)')
          .eq('id', grantId)
          .single();
        if (error || !grant) return errorResponse(req, 'Grant not found', 404);

        const { data: tasks } = await userClient(token)
          .from('tasks')
          .select('*')
          .eq('tracked_grant_id', grantId)
          .order('due_date', { ascending: true, nullsFirst: false });

        const { data: history } = await supabase
          .from('grant_status_history')
          .select('*, from_status:pipeline_statuses!grant_status_history_from_status_id_fkey(name, color), to_status:pipeline_statuses!grant_status_history_to_status_id_fkey(name, color)')
          .eq('tracked_grant_id', grantId)
          .order('changed_at', { ascending: false });

        return jsonResponse(req, { ...grant, tasks: tasks || [], history: history || [] });
      }

      stage = 'list';
      // Without a project, the caller's own grants; a project's may be a teammate's
      const access = projectId ? await projectAccess(supabase, projectId, userId) : null;
      if (projectId && !access) return errorResponse(req, 'Project not found', 404);
      const ownerId = access?.ownerId ?? userId;
      let query = supabase
        .from('tracked_grants')
        .select('*, pipeline_statuses(name, slug, color, is_terminal)')
        .eq('user_id', ownerId);
      if (projectId) query = query.eq('project_id', projectId);

      const statuses = url.searchParams.get('statuses');
      if (statuses) {
        const statusSlugs = statuses.split(',');
        const { data: statusIds } = await supabase
          .from('pipeline_statuses')
          .select('id')
          .eq('user_id', ownerId)
          .in('slug', statusSlugs);
        if (statusIds && statusIds.length > 0) {
          query = query.in('status_id', statusIds.map((s: { id: string }) => s.id));
        }
      }

      const funderSearch = url.searchParams.get('funder');
      if (funderSearch) query = query.ilike('funder_name', `%${funderSearch}%`);

      const deadlineFrom = url.searchParams.get('deadline_from');
      const deadlineTo = url.searchParams.get('deadline_to');
      if (deadlineFrom) query = query.gte('deadline', deadlineFrom);
      if (deadlineTo) query = query.lte('deadline', deadlineTo);

      const sortBy = url.searchParams.get('sort_by') || 'added_at';
      const sortOrder = url.searchParams.get('sort_order') === 'asc';
      query = query.order(sortBy, { ascending: sortOrder });

      const page = parseInt(url.searchParams.get('page') || '1');
      const perPage = parseInt(url.searchParams.get('per_page') || '50');
      const from = (page - 1) * perPage;
      query = query.range(from, from + perPage - 1);

      const { data: grants, error, count } = await query;
      if (error) return errorResponse(req, sanitiseError(error), 500, { stage });

      if (isExport) {
        const csvHeader = 'Funder Name,Grant Title,Status,Amount,Deadline,Notes,URL,Source,Added,Updated';
        const csvRows = (grants || []).map((g: any) => {
          const status = g.pipeline_statuses?.name || '';
          return [
            `"${(g.funder_name || '').replace(/"/g, '""')}"`,
            `"${(g.grant_title || '').replace(/"/g, '""')}"`,
            `"${status}"`,
            g.amount || '',
            g.deadline || '',
            `"${(g.notes || '').replace(/"/g, '""')}"`,
            `"${(g.grant_url || '').replace(/"/g, '""')}"`,
            g.source || '',
            g.added_at || '',
            g.updated_at || '',
          ].join(',');
        });
        const csv = [csvHeader, ...csvRows].join('\n');
        return new Response(csv, {
          headers: {
            ...CORS_HEADERS(req),
            'Content-Type': 'text/csv',
            'Content-Disposition': 'attachment; filename="tracked_grants.csv"',
          },
        });
      }

      return jsonResponse(req, { grants: grants || [], total: count, page, per_page: perPage, can_edit: access?.canEdit ?? true });
    }

    if (req.method === 'POST') {
      stage = 'post';
      const body = await req.json();

      if (body.import && Array.isArray(body.rows)) {
        stage = 'post_import';
        const projectId = body.project_id;
        if (!projectId) return errorResponse(req, 'project_id required for import');
        const access = await projectAccess(supabase, projectId, userId);
        if (!access?.canEdit) return errorResponse(req, "You can't edit this project", 403);

        const { data: userStatuses } = await supabase
          .from('pipeline_statuses')
          .select('id, name, slug')
          .eq('user_id', access.ownerId)
          .order('sort_order');
        const defaultStatusId = (userStatuses as any[] | null)?.find((s) => s.slug === 'researching')?.id;
        if (!defaultStatusId) return errorResponse(req, 'Pipeline statuses not configured', 500);

        const imported: any[] = [];
        const errors: any[] = [];
        for (let i = 0; i < body.rows.length; i++) {
          const row = body.rows[i];
          try {
            let statusId = defaultStatusId;
            if (row.status) {
              const match = (userStatuses as any[] | null)?.find((s) =>
                s.name.toLowerCase() === row.status.toLowerCase() ||
                s.slug === row.status.toLowerCase().replace(/\s+/g, '_')
              );
              if (match) statusId = match.id;
            }
            const { data, error } = await supabase.from('tracked_grants').insert({
              project_id: projectId,
              user_id: access.ownerId,
              funder_name: row.funder_name || 'Unknown Funder',
              funder_ein: row.funder_ein || null,
              grant_title: row.grant_title || null,
              amount: row.amount ? parseFloat(row.amount) : null,
              deadline: row.deadline || null,
              notes: row.notes || null,
              grant_url: row.url || null,
              status_id: statusId,
              source: 'csv_import',
              is_external: true,
            }).select().single();
            if (error) throw error;
            imported.push(data);
          } catch (err: any) {
            errors.push({ row: i + 1, error: sanitiseError(err, 'Could not import this row') });
          }
        }

        // Fire-and-forget: auto-fetch deadlines for all successfully imported grants
        for (const grant of imported) {
          if (grant.funder_ein && !grant.deadline) {
            fireAndForgetDeadlineFetch(supabase, grant);
          }
        }

        // Fire-and-forget: trigger website lookups for imported funders
        const einsForWebsiteLookup = new Set<string>();
        for (const grant of imported) {
          if (grant.funder_ein) einsForWebsiteLookup.add(grant.funder_ein);
        }
        for (const ein of einsForWebsiteLookup) {
          fireAndForgetWebsiteLookup(ein);
        }

        return jsonResponse(req, { imported: imported.length, errors, total: body.rows.length });
      }

      stage = 'post_create';
      const { project_id, funder_ein, funder_name, grant_title, status_slug, amount, deadline, grant_url, notes, source, is_external } = body;
      if (!project_id || !funder_name) return errorResponse(req, 'project_id and funder_name are required');
      const access = await projectAccess(supabase, project_id, userId);
      if (!access?.canEdit) return errorResponse(req, "You can't edit this project", 403);

      let statusId: string | undefined;
      if (body.status_id) {
        const { data: status, error: statusError } = await supabase
          .from('pipeline_statuses')
          .select('id')
          .eq('id', body.status_id)
          .eq('user_id', access.ownerId)
          .maybeSingle();
        if (statusError) return errorResponse(req, sanitiseError(statusError), 500, { stage });
        if (!status) return errorResponse(req, 'Status not found');
        statusId = body.status_id;
      } else {
        const slug = status_slug || 'researching';
        const { data: status } = await supabase
          .from('pipeline_statuses')
          .select('id')
          .eq('user_id', access.ownerId)
          .eq('slug', slug)
          .single();
        statusId = (status as { id: string } | null)?.id;
        if (!statusId) return errorResponse(req, `Status '${slug}' not found`, 400);
      }

      const { data: grant, error } = await supabase.from('tracked_grants').insert({
        project_id,
        user_id: access.ownerId,
        funder_ein: funder_ein || null,
        funder_name,
        grant_title: grant_title || null,
        status_id: statusId,
        amount: amount ? parseFloat(amount) : null,
        deadline: deadline || null,
        grant_url: grant_url || null,
        notes: notes || null,
        source: source || (is_external ? 'manual' : 'search'),
        is_external: is_external || false,
      }).select('*, pipeline_statuses(name, slug, color, is_terminal)').single();
      if (error) return errorResponse(req, sanitiseError(error), 500, { stage });

      // Fire-and-forget: auto-fetch deadline from funder's website
      if (grant && funder_ein && !deadline) {
        fireAndForgetDeadlineFetch(supabase, grant as any);
      }

      // Fire-and-forget: trigger website lookup for the newly tracked funder
      if (funder_ein) {
        fireAndForgetWebsiteLookup(funder_ein);
      }

      return jsonResponse(req, grant, 201);
    }

    if (req.method === 'PUT') {
      stage = 'put';
      const body = await req.json();
      const grantId = body.id || url.searchParams.get('grant_id');
      if (!grantId) return errorResponse(req, 'Grant ID required');
      const access = await grantAccess(supabase, grantId, userId);
      if (!access) return errorResponse(req, 'Grant not found', 404);
      if (!access.canEdit) return errorResponse(req, "You can't edit this project", 403);
      const updates: any = {};
      if (body.funder_name !== undefined) updates.funder_name = body.funder_name;
      if (body.grant_title !== undefined) updates.grant_title = body.grant_title;
      if (body.amount !== undefined) updates.amount = body.amount ? parseFloat(body.amount) : null;
      if (body.deadline !== undefined) updates.deadline = body.deadline || null;
      if (body.grant_url !== undefined) updates.grant_url = body.grant_url || null;
      if (body.notes !== undefined) updates.notes = body.notes;
      if (body.awarded_amount !== undefined) updates.awarded_amount = body.awarded_amount ? parseFloat(body.awarded_amount) : null;
      if (body.awarded_date !== undefined) updates.awarded_date = body.awarded_date || null;
      if (body.status_id) {
        const { data: status, error: statusError } = await supabase
          .from('pipeline_statuses')
          .select('id')
          .eq('id', body.status_id)
          .eq('user_id', access.ownerId)
          .maybeSingle();
        if (statusError) return errorResponse(req, sanitiseError(statusError), 500, { stage });
        if (!status) return errorResponse(req, 'Status not found');
        updates.status_id = body.status_id;
      } else if (body.status_slug) {
        const { data: status } = await supabase
          .from('pipeline_statuses')
          .select('id')
          .eq('user_id', access.ownerId)
          .eq('slug', body.status_slug)
          .single();
        if (status) updates.status_id = (status as { id: string }).id;
      }
      // The owner hears about a teammate's change
      const { data: before } = access.ownerId === userId ? { data: null } : await supabase
        .from('tracked_grants').select('status_id, deadline').eq('id', grantId).maybeSingle();
      const { data: grant, error } = await supabase
        .from('tracked_grants')
        .update(updates)
        .eq('id', grantId)
        .eq('project_id', access.projectId)
        .setHeader('x-acting-user', userId) // for the status history
        .select('*, pipeline_statuses(name, slug, color, is_terminal)')
        .single();
      if (error) return errorResponse(req, sanitiseError(error), 500, { stage });
      if (!grant) return errorResponse(req, 'Grant not found', 404);
      if (before) {
        const changes = [
          { setting: 'status_changed', field: 'status', changed: grant.status_id !== before.status_id, value: grant.pipeline_statuses?.name },
          { setting: 'deadline_changed', field: 'deadline', changed: grant.deadline !== before.deadline, value: grant.deadline },
        ] as const;
        for (const { setting, field, changed, value } of changes) {
          if (!changed) continue;
          await notify(supabase, [access.ownerId], setting, 'grant_changed', { grant_id: grantId, field }, {
            value,
            grant_name: grant.grant_title || grant.funder_name,
            by: await actorEmail(supabase, userId),
            link: `https://fundermatch.org/projects/${access.projectId}/tracker`,
          });
        }
      }
      return jsonResponse(req, grant);
    }

    if (req.method === 'DELETE') {
      stage = 'delete';
      const grantId = url.searchParams.get('grant_id');
      if (!grantId) return errorResponse(req, 'Grant ID required');
      const access = await grantAccess(supabase, grantId, userId);
      if (!access) return errorResponse(req, 'Grant not found', 404);
      if (!access.canEdit) return errorResponse(req, "You can't edit this project", 403);
      const { error } = await supabase
        .from('tracked_grants')
        .delete()
        .eq('id', grantId)
        .eq('project_id', access.projectId);
      if (error) return errorResponse(req, sanitiseError(error), 500, { stage });
      return jsonResponse(req, { success: true });
    }

    return errorResponse(req, 'Method not allowed', 405);
  } catch (err: any) {
    console.error('tracked-grants error at stage', stage, ':', err);
    const message = err?.message || 'Internal server error';
    const status = statusForAuthError(message);
    return errorResponse(req, status === 401 ? message : sanitiseError(err), status, { stage });
  }
});
