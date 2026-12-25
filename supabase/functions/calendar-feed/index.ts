// Phase 3D: Calendar feed (.ics) generation
// Public endpoint authenticated by token in URL, authenticated endpoints use JWT
// Auth: local JWT decode via authFromRequest + adminClient (service-role for
// user-filtered queries). Replaces the createUserScopedClient flow that was
// unreliable in the Edge runtime.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import { allRows } from "../_shared/all_rows.ts";
import { authFromRequest, adminClient, statusForAuthError, userClient } from "../_shared/auth.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { sanitiseError } from "../_shared/errors.ts";
import { projectAccess } from "../_shared/project_access.ts";
import { ipRateLimit } from "../_shared/rate_limit.ts";

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

const CORS_HEADERS_OPTS = { allowAny: true, methods: "GET, POST, DELETE, OPTIONS" } as const;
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

function formatDate(dateStr: string): string {
  return dateStr.replace(/-/g, '');
}

/** Text as a calendar file holds it: on one line, with each line break written \n. */
function escapeIcs(text: string): string {
  return text
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,')
    .replace(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/g, '\\n')
    .replace(/[^\P{Cc}\t]/gu, '');
}

/** A line as a calendar file holds it: at most 75 bytes, carried on after a line break and a space. */
function foldLine(line: string): string {
  if (line.length <= 25) return line; // at most 3 bytes each
  let folded = '', length = 0;
  for (const char of line) {
    const code = char.codePointAt(0)!;
    const bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (length + bytes > 75) {
      folded += '\r\n ';
      length = 1;
    }
    folded += char;
    length += bytes;
  }
  return folded;
}

// ---------------------------------------------------------------------------
// Per-IP rate limit for the public token GET path.
//
// Implementation lifted into supabase/functions/_shared/rate_limit.ts so
// share-link and calendar-feed both consume the same control (pen-test
// 2026-05-10, P1 roadmap item from 2026-05-09 report). Original inline
// implementation lived here as part of FM-2026-05-09-01 / PR #62.
// ---------------------------------------------------------------------------


Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS(req) });
  }

  const url = new URL(req.url);
  const serviceRoleClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  // GET with token parameter = serve .ics feed (public, no auth needed)
  const feedToken = url.searchParams.get('token');
  if (req.method === 'GET' && feedToken) {
    // Defense-in-depth per-IP rate limit (60 req/min/IP). Shared helper.
    const limited = await ipRateLimit(req, {
      namespace: "calendar-feed-public-get",
      extraHeaders: CORS_HEADERS(req),
    });
    if (!limited.allow && limited.response) return limited.response;

    // Look up feed by token
    const { data: feed, error: feedError } = await serviceRoleClient
      .from('calendar_feeds')
      .select('*')
      .eq('token', feedToken)
      .single();

    if (feedError || !feed) {
      return new Response('Not Found', { status: 404 });
    }

    // Update last_accessed
    await serviceRoleClient
      .from('calendar_feeds')
      .update({ last_accessed: new Date().toISOString() })
      .eq('id', feed.id);

    // Get tracked grants with deadlines
    let grantsQuery = serviceRoleClient
      .from('tracked_grants')
      .select('*, pipeline_statuses(user_id, name)')
      .eq('user_id', feed.user_id)
      .not('deadline', 'is', null);

    if (feed.project_id) {
      grantsQuery = grantsQuery.eq('project_id', feed.project_id);
    }

    // A calendar app keeps the events it has when a refresh fails
    const failed = (error: unknown) => {
      sanitiseError(error);
      return new Response('Calendar unavailable', { status: 503, headers: CORS_HEADERS(req) });
    };
    const { data: grants, error: grantsError } = await allRows(grantsQuery);
    if (grantsError) return failed(grantsError);

    // Get project name for calendar title
    let calName = 'FunderMatch Deadlines';
    if (feed.project_id) {
      const { data: project } = await serviceRoleClient
        .from('projects')
        .select('name')
        .eq('id', feed.project_id)
        .eq('user_id', feed.user_id)
        .maybeSingle();
      if (project) calName = `FunderMatch - ${project.name}`;
    }

    // The grant a task or report belongs to, when it is the feed owner's
    const ownGrant = (row: any) =>
      row.tracked_grants?.user_id === feed.user_id ? row.tracked_grants : null;

    // Build .ics content
    const events: string[] = [];
    // When this copy of the calendar was made, as 20300102T030405Z
    const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');

    for (const g of grants) {
      const pipelineStatus = (g as any).pipeline_statuses;
      const status = pipelineStatus?.user_id === feed.user_id ? pipelineStatus.name : '';
      const summary = escapeIcs(`DEADLINE: ${g.funder_name}${g.grant_title ? ' - ' + g.grant_title : ''}`);
      const description = escapeIcs(
        `Status: ${status}` +
        (g.amount ? `\nAmount: $${parseFloat(g.amount).toLocaleString()}` : '') +
        `\nView: https://fundermatch.org/projects/${g.project_id}`
      );

      events.push(
        `BEGIN:VEVENT\r\n` +
        `UID:grant-${g.id}@fundermatch.org\r\n` +
        `DTSTAMP:${stamp}\r\n` +
        `DTSTART;VALUE=DATE:${formatDate(g.deadline)}\r\n` +
        `SUMMARY:${summary}\r\n` +
        `DESCRIPTION:${description}\r\n` +
        `BEGIN:VALARM\r\nTRIGGER:-P7D\r\nACTION:DISPLAY\r\nDESCRIPTION:Grant deadline in 7 days\r\nEND:VALARM\r\n` +
        `BEGIN:VALARM\r\nTRIGGER:-P1D\r\nACTION:DISPLAY\r\nDESCRIPTION:Grant deadline tomorrow\r\nEND:VALARM\r\n` +
        `END:VEVENT`
      );
    }

    // Include tasks if enabled
    if (feed.include_tasks) {
      let tasksQuery = serviceRoleClient
        .from('tasks')
        .select('*, tracked_grants(user_id, funder_name, grant_title)')
        .eq('user_id', feed.user_id)
        .not('due_date', 'is', null)
        .neq('status', 'done');

      if (feed.project_id) {
        tasksQuery = tasksQuery.eq('project_id', feed.project_id);
      }

      const { data: tasks, error: tasksError } = await allRows(tasksQuery);
      if (tasksError) return failed(tasksError);

      for (const t of tasks) {
        const grantInfo = ownGrant(t);
        const summary = escapeIcs(`TASK: ${t.title}`);
        const description = escapeIcs([
          grantInfo && `Grant: ${grantInfo.funder_name}${grantInfo.grant_title ? ' - ' + grantInfo.grant_title : ''}`,
          t.description,
        ].filter(Boolean).join('\n'));

        events.push(
          `BEGIN:VEVENT\r\n` +
          `UID:task-${t.id}@fundermatch.org\r\n` +
          `DTSTAMP:${stamp}\r\n` +
          `DTSTART;VALUE=DATE:${formatDate(t.due_date)}\r\n` +
          `SUMMARY:${summary}\r\n` +
          `DESCRIPTION:${description}\r\n` +
          `BEGIN:VALARM\r\nTRIGGER:-P1D\r\nACTION:DISPLAY\r\nDESCRIPTION:Task due tomorrow\r\nEND:VALARM\r\n` +
          `END:VEVENT`
        );
      }
    }

    // Include post-award compliance reporting deadlines (FM-IC-RPT-002).
    // Default ON; opt out per-feed via include_compliance. Mirrors the grant /
    // task event emission above so reporting due dates land in the user's
    // subscribed Google / Outlook / Apple calendar alongside grant deadlines.
    if (feed.include_compliance !== false) {
      let complianceQuery = serviceRoleClient
        .from('compliance_requirements')
        .select('*, tracked_grants(user_id, funder_name, grant_title)')
        .eq('user_id', feed.user_id)
        .not('due_date', 'is', null)
        .not('status', 'in', '(submitted,approved)');

      if (feed.project_id) {
        complianceQuery = complianceQuery.eq('project_id', feed.project_id);
      }

      const { data: requirements, error: requirementsError } = await allRows(complianceQuery);
      if (requirementsError) return failed(requirementsError);

      const projects = new Set<string>();
      try {
        await Promise.all([...new Set<string>(requirements.map((c) => c.project_id))].map(async (id) => {
          if (await projectAccess(serviceRoleClient, id, feed.user_id)) projects.add(id);
        }));
      } catch (error) {
        return failed(error);
      }

      const REQ_TYPE_LABELS: Record<string, string> = {
        narrative_report: 'Narrative report',
        financial_report: 'Financial report',
        progress_report: 'Progress report',
        site_visit: 'Site visit',
        audit: 'Audit',
        final_report: 'Final report',
        other: 'Report',
      };

      for (const c of requirements.filter((c) => projects.has(c.project_id))) {
        const grantInfo = ownGrant(c);
        const typeLabel = REQ_TYPE_LABELS[(c as any).type] || 'Report';
        const summary = escapeIcs(`REPORT DUE: ${c.title}`);
        const description = escapeIcs(
          `Type: ${typeLabel}` +
          `\nStatus: ${c.status}` +
          (grantInfo ? `\nGrant: ${grantInfo.funder_name}${grantInfo.grant_title ? ' - ' + grantInfo.grant_title : ''}` : '') +
          (c.assignee_email ? `\nAssigned to: ${c.assignee_email}` : '') +
          (c.description ? `\n${c.description}` : '') +
          `\nView: https://fundermatch.org/projects/${c.project_id}`
        );

        events.push(
          `BEGIN:VEVENT\r\n` +
          `UID:compliance-${c.id}@fundermatch.org\r\n` +
          `DTSTAMP:${stamp}\r\n` +
          `DTSTART;VALUE=DATE:${formatDate(c.due_date)}\r\n` +
          `SUMMARY:${summary}\r\n` +
          `DESCRIPTION:${description}\r\n` +
          `BEGIN:VALARM\r\nTRIGGER:-P7D\r\nACTION:DISPLAY\r\nDESCRIPTION:Report due in 7 days\r\nEND:VALARM\r\n` +
          `BEGIN:VALARM\r\nTRIGGER:-P1D\r\nACTION:DISPLAY\r\nDESCRIPTION:Report due tomorrow\r\nEND:VALARM\r\n` +
          `END:VEVENT`
        );
      }
    }

    const icsContent =
      `BEGIN:VCALENDAR\r\n` +
      `VERSION:2.0\r\n` +
      `PRODID:-//FunderMatch//Calendar//EN\r\n` +
      `X-WR-CALNAME:${escapeIcs(calName)}\r\n` +
      `CALSCALE:GREGORIAN\r\n` +
      `METHOD:PUBLISH\r\n` +
      events.map((event) => event + '\r\n').join('') +
      `END:VCALENDAR\r\n`;

    return new Response(icsContent.split('\r\n').map(foldLine).join('\r\n'), {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="fundermatch.ics"',
        'Cache-Control': 'max-age=3600',
        ...CORS_HEADERS(req),
      },
    });
  }

  // Authenticated endpoints for managing feeds
  try {
    const { userId, token: sessionToken } = await authFromRequest(req);
    const supabase = adminClient();

    if (req.method === 'GET') {
      // List user's feeds
      const { data: feeds, error } = await userClient(sessionToken)
        .from('calendar_feeds')
        .select('*, projects(name)')
        .eq('user_id', userId);

      if (error) return errorResponse(req, sanitiseError(error), 500);
      return jsonResponse(req, feeds || []);
    }

    if (req.method === 'POST') {
      const body = await req.json();
      const projectId = body.project_id || null;
      const includeTasks = body.include_tasks !== false;
      const includeCompliance = body.include_compliance !== false;

      if (projectId) {
        const { data: project, error: projectError } = await supabase
          .from('projects')
          .select('id')
          .eq('id', projectId)
          .eq('user_id', userId)
          .maybeSingle();
        if (projectError) return errorResponse(req, sanitiseError(projectError), 500);
        if (!project) return errorResponse(req, 'Project not found', 404);
      }

      // Generate a secure random token
      const token = crypto.randomUUID() + '-' + crypto.randomUUID();

      const { data: feed, error } = await supabase.from('calendar_feeds').insert({
        user_id: userId,
        project_id: projectId,
        token,
        include_tasks: includeTasks,
        include_compliance: includeCompliance,
      }).select().single();

      if (error) return errorResponse(req, sanitiseError(error), 500);

      const feedUrl = `${SUPABASE_URL}/functions/v1/calendar-feed?token=${token}`;
      return jsonResponse(req, { ...feed, feed_url: feedUrl }, 201);
    }

    if (req.method === 'DELETE') {
      // The Settings page sends the id in the body
      const feedId = url.searchParams.get('id') || (await req.json().catch(() => null))?.id;
      if (!feedId) return errorResponse(req, 'Feed ID required');

      const { error } = await supabase
        .from('calendar_feeds')
        .delete()
        .eq('id', feedId)
        .eq('user_id', userId);

      if (error) return errorResponse(req, sanitiseError(error), 500);
      return jsonResponse(req, { success: true });
    }

    return errorResponse(req, 'Method not allowed', 405);
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = statusForAuthError(msg);
    return errorResponse(req, status === 401 ? msg : sanitiseError(err), status);
  }
});
