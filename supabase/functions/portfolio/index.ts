// Phase 3A: Cross-project portfolio view with aggregate metrics.
// Auth: see _shared/auth.ts -- decodes JWT payload locally and queries via
// service-role client filtered by user_id.

import { allRows } from "../_shared/all_rows.ts";
import { authFromRequest, adminClient, statusForAuthError } from "../_shared/auth.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { sanitiseError } from "../_shared/errors.ts";

const CORS_HEADERS_OPTS = { methods: "GET, OPTIONS" } as const;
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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS(req) });
  if (req.method !== 'GET') return errorResponse(req, 'Method not allowed', 405);

  try {
    const { userId } = await authFromRequest(req);
    const supabase = adminClient();
    const url = new URL(req.url);

    const { data: grants, error: grantsError } = await allRows(supabase
      .from('tracked_grants')
      .select('*, pipeline_statuses(name, slug, color, is_terminal), projects(name)')
      .eq('user_id', userId));
    if (grantsError) return errorResponse(req, sanitiseError(grantsError), 500);

    const totalTracked = grants.length;
    const awardedGrants = grants.filter((g: any) => g.pipeline_statuses?.slug === 'awarded');
    const declinedGrants = grants.filter((g: any) => g.pipeline_statuses?.slug === 'declined');
    const activeGrants = grants.filter((g: any) => !g.pipeline_statuses?.is_terminal);
    const pendingAsk = activeGrants.reduce((sum: number, g: any) => sum + (parseFloat(g.amount) || 0), 0);
    const totalAwarded = awardedGrants.reduce((sum: number, g: any) => sum + (parseFloat(g.awarded_amount) || parseFloat(g.amount) || 0), 0);
    const decided = awardedGrants.length + declinedGrants.length;
    const winRate = decided > 0 ? Math.round((awardedGrants.length / decided) * 100) : null;

    // Days, so one due today still counts
    const today = new Date().toISOString().slice(0, 10);
    const thirtyDaysOut = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const upcomingDeadlines = grants.filter((g: any) => {
      if (!g.deadline || g.pipeline_statuses?.is_terminal) return false;
      return g.deadline >= today && g.deadline <= thirtyDaysOut;
    }).length;

    const statusCounts: Record<string, { name: string; color: string; count: number }> = {};
    for (const g of grants) {
      const slug = (g as any).pipeline_statuses?.slug || 'unknown';
      if (!statusCounts[slug]) {
        statusCounts[slug] = {
          name: (g as any).pipeline_statuses?.name || slug,
          color: (g as any).pipeline_statuses?.color || '#95A5A6',
          count: 0,
        };
      }
      statusCounts[slug].count++;
    }
    const pipelineBreakdown = Object.values(statusCounts);

    let filteredGrants = grants;
    const projectIds = url.searchParams.get('project_ids');
    if (projectIds) {
      const ids = projectIds.split(',');
      filteredGrants = filteredGrants.filter((g: any) => ids.includes(g.project_id));
    }
    const statuses = url.searchParams.get('statuses');
    if (statuses) {
      const slugs = statuses.split(',');
      filteredGrants = filteredGrants.filter((g: any) => slugs.includes((g as any).pipeline_statuses?.slug));
    }
    const funderSearch = url.searchParams.get('funder');
    if (funderSearch) {
      const search = funderSearch.toLowerCase();
      filteredGrants = filteredGrants.filter((g: any) => g.funder_name?.toLowerCase().includes(search));
    }

    const sortBy = url.searchParams.get('sort_by') || 'updated_at';
    const sortAsc = url.searchParams.get('sort_order') === 'asc';
    filteredGrants.sort((a: any, b: any) => {
      const aVal = a[sortBy] || '';
      const bVal = b[sortBy] || '';
      const cmp = typeof aVal === 'number' ? aVal - bVal : String(aVal).localeCompare(String(bVal));
      return sortAsc ? cmp : -cmp;
    });

    const formattedGrants = filteredGrants.map((g: any) => ({
      id: g.id,
      project_id: g.project_id,
      project_name: g.projects?.name || '',
      funder_name: g.funder_name,
      funder_ein: g.funder_ein,
      grant_title: g.grant_title,
      status_name: g.pipeline_statuses?.name || '',
      status_slug: g.pipeline_statuses?.slug || '',
      status_color: g.pipeline_statuses?.color || '#95A5A6',
      amount: g.amount,
      deadline: g.deadline,
      notes: g.notes,
      grant_url: g.grant_url,
      source: g.source,
      added_at: g.added_at,
      updated_at: g.updated_at,
    }));

    return jsonResponse(req, {
      metrics: {
        total_tracked: totalTracked,
        active_proposals: activeGrants.length,
        pending_ask: pendingAsk,
        win_rate: winRate,
        total_awarded: totalAwarded,
        upcoming_deadlines: upcomingDeadlines,
      },
      pipeline_breakdown: pipelineBreakdown,
      grants: formattedGrants,
    });
  } catch (err: any) {
    console.error('portfolio error:', err);
    const msg = err?.message || 'Internal server error';
    const status = statusForAuthError(msg);
    return errorResponse(req, status === 401 ? msg : sanitiseError(err), status);
  }
});
