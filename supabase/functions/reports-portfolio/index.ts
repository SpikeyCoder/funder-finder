import { sanitiseError } from '../_shared/errors.ts';
// Phase 4: Advanced portfolio reporting with breakdowns and charts data
// Auth: local JWT decode via authFromRequest + adminClient (service-role for
// user-filtered queries). Replaces the createUserScopedClient flow that was
// unreliable in the Edge runtime.
import { allRows, newestFirst } from "../_shared/all_rows.ts";
import { authFromRequest, adminClient, statusForAuthError, userClient } from "../_shared/auth.ts";

import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { filterGrants, filterOptions, GRANT_COLUMNS, parseFilters, type ReportGrant, summarise } from "../_shared/report.ts";

const CORS_OPTS = { methods: "GET, OPTIONS" } as const;
function CORS(req: Request | null = null): Record<string, string> {
  return _corsHeaders(req?.headers.get("origin") ?? null, CORS_OPTS);
}

function json(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS(req), 'Content-Type': 'application/json' } });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS(req) });
  if (req.method !== 'GET') return json(req, { error: 'Method not allowed' }, 405);

  try {
    const { userId, token } = await authFromRequest(req);
    const supabase = adminClient();

    const params = new URL(req.url).searchParams;
    const filters = parseFilters((name) => params.get(name));
    if (!filters) return json(req, { error: 'Unknown period' }, 400);

    const [grantRows, complianceRows] = await Promise.all([
      allRows(supabase.from('tracked_grants').select(GRANT_COLUMNS).eq('user_id', userId)),
      allRows(userClient(token).from('compliance_requirements').select('id, tracked_grant_id, status, due_date').eq('user_id', userId)),
    ]);
    if (grantRows.error) throw grantRows.error;
    if (complianceRows.error) throw complianceRows.error;

    // Oldest first, so projects keep their places as grants are added
    const all = (grantRows.data as ReportGrant[]).sort(newestFirst('added_at')).reverse();
    const grants = filterGrants(all, filters);
    // Unfiltered, this also counts requirements on grants a teammate tracks
    const filtered = filters.period !== 'all' || filters.projectIds.length > 0 || filters.statuses.length > 0;
    const shown = new Set(grants.map(g => g.id));
    const compliance = complianceRows.data.filter(c => !filtered || shown.has(c.tracked_grant_id));

    // Late from the day after it was due
    const today = new Date().toISOString().slice(0, 10);
    const complianceSummary = {
      total: compliance.length,
      compliant: compliance.filter(c => ['submitted', 'approved'].includes(c.status)).length,
      upcoming: compliance.filter(c => c.status === 'upcoming' && c.due_date && c.due_date >= today).length,
      overdue: compliance.filter(c => c.due_date && c.due_date < today && !['submitted', 'approved'].includes(c.status)).length,
    };

    return json(req, {
      ...summarise(grants),
      compliance: complianceSummary,
      filters: filterOptions(all),
    });
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = statusForAuthError(msg);
    if (status === 401 || status === 403) {
      return json(req, { error: msg }, status);
    }
    return json(req, { error: sanitiseError(err, 'Internal server error') }, status);
  }
});
