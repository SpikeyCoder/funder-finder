import { sanitiseError } from '../_shared/errors.ts';
// Phase 5A: Exports the grants a report covers, as CSV or JSON
// Auth: local JWT decode via authFromRequest + adminClient (service-role for
// user-filtered queries). Replaces the createUserScopedClient flow that was
// unreliable in the Edge runtime.
import { allRows, newestFirst } from "../_shared/all_rows.ts";
import { authFromRequest, adminClient, statusForAuthError } from "../_shared/auth.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { filterGrants, GRANT_COLUMNS, parseFilters, type ReportGrant, toCsv } from "../_shared/report.ts";

const CORS_OPTS = { methods: "POST, OPTIONS" } as const;
function CORS(req: Request | null = null): Record<string, string> {
  return _corsHeaders(req?.headers.get("origin") ?? null, CORS_OPTS);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS(req) });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: { ...CORS(req), 'Content-Type': 'application/json' },
    });
  }

  try {
    const { userId } = await authFromRequest(req);
    const supabase = adminClient();

    const body = await req.json().catch(() => ({}));
    const { format = 'csv' } = body;
    const filters = parseFilters((name) => body[name]);
    if (!filters) {
      return new Response(JSON.stringify({ error: 'Unknown period' }), {
        status: 400, headers: { ...CORS(req), 'Content-Type': 'application/json' },
      });
    }

    const { data, error } = await allRows(supabase
      .from('tracked_grants')
      .select(GRANT_COLUMNS)
      .eq('user_id', userId));
    if (error) throw error;
    const grants = filterGrants((data as ReportGrant[]).sort(newestFirst('added_at')), filters);

    if (format === 'csv') {
      return new Response(toCsv(grants), {
        headers: {
          ...CORS(req),
          'Content-Type': 'text/csv',
          'Content-Disposition': `attachment; filename="fundermatch-report-${new Date().toISOString().split('T')[0]}.csv"`,
        },
      });
    }

    // Return JSON summary for other formats
    return new Response(JSON.stringify({ grants: grants.length, format: 'json', data: grants }), {
      headers: { ...CORS(req), 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = statusForAuthError(msg);
    if (status === 401 || status === 403) {
      return new Response(JSON.stringify({ error: msg }), {
        status, headers: { ...CORS(req), 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: sanitiseError(err, 'Internal server error') }), {
      status: 500, headers: { ...CORS(req), 'Content-Type': 'application/json' },
    });
  }
});
