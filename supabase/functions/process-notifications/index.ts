import { sanitiseError } from '../_shared/errors.ts';
// Phase 3C: Process notification queue
// Called every hour by pg_cron (invoke_process_notifications) to queue
// reminders and new-match alerts and email what is queued

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const MAILGUN_API_KEY = Deno.env.get('MAILGUN_API_KEY') || '';
const MAILGUN_DOMAIN = Deno.env.get('MAILGUN_DOMAIN') || 'mg.fundermatch.org';

import { allRows } from "../_shared/all_rows.ts";
import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";
import { cronAuthorized } from "../_shared/cron_auth.ts";
import { notificationEmail } from "../_shared/notification_email.ts";
import { currentPayload } from "../_shared/notify.ts";
import { subjectLine } from "../_shared/email_text.ts";

const CORS_HEADERS_OPTS = { methods: "POST, OPTIONS" } as const;
function CORS_HEADERS(req: Request | null = null): Record<string, string> {
  return _corsHeaders(req?.headers.get("origin") ?? null, CORS_HEADERS_OPTS);
}

function jsonResponse(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS(req), 'Content-Type': 'application/json' },
  });
}

// FM-2026-06-17-04: defense-in-depth cron-only auth gate. This endpoint is
// designed to be invoked by pg_cron / the Supabase scheduler -- it uses
// the service-role key internally and has no per-user authorization.
// It is deployed with --no-verify-jwt, so the caller must present
// CRON_SECRET (`X-Cron-Secret: <value>` or
// `Authorization: Bearer cron:<value>`). The shared check fails closed:
// with CRON_SECRET unset, every call is refused (it used to be allowed).

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS(req) });
  }

  if (req.method !== 'POST') {
    return jsonResponse(req, { error: 'Method not allowed' }, 405);
  }

// FM-2026-06-17-04: require CRON_SECRET (fails closed when unset).
if (!cronAuthorized(req, Deno.env.get('CRON_SECRET') || '')) {
  return new Response(JSON.stringify({ error: 'forbidden' }), {
    status: 403,
    headers: { ...CORS_HEADERS(req), 'Content-Type': 'application/json' },
  });
}

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    const body = await req.json().catch(() => ({}));
    const action = body.action || 'process';

    let results: any = {};

    if (action === 'schedule_reminders' || action === 'all') {
      // Schedule deadline reminders
      const scheduled = await scheduleDeadlineReminders(supabase);
      results.deadline_reminders_scheduled = scheduled;

      // Schedule task reminders
      const taskScheduled = await scheduleTaskReminders(supabase);
      results.task_reminders_scheduled = taskScheduled;

      // FM-IC-NTF-001: Queue "new matching funder" alerts
      const matchScheduled = await scheduleNewMatchNotifications(supabase);
      results.new_match_notifications_scheduled = matchScheduled;
    }

    if (action === 'process' || action === 'all') {
      // Process pending notifications
      const processed = await processQueue(supabase);
      results.notifications_processed = processed;
    }

    return jsonResponse(req, results);
  } catch (err: any) {
    console.error('process-notifications error:', err);
    return jsonResponse(req, { error: sanitiseError(err, 'Internal server error') }, 500);
  }
});

async function scheduleDeadlineReminders(supabase: any): Promise<number> {
  // Get all users with email enabled
  const { data: prefs, error: prefsError } = await allRows(supabase
    .from('notification_preferences')
    .select('id, user_id, deadline_reminders')
    .eq('email_enabled', true));

  if (prefsError) { sanitiseError(prefsError); return 0; }

  let scheduled = 0;
  const today = new Date();

  for (const pref of prefs) {
    const reminderDays: number[] = pref.deadline_reminders || [30, 14, 7, 3, 1];

    // Get user's email
    const { data: userData } = await supabase.auth.admin.getUserById(pref.user_id);
    if (!userData?.user?.email) continue;
    const email = userData.user.email;

    // Get tracked grants with upcoming deadlines
    const { data: grants, error } = await allRows(supabase
      .from('tracked_grants')
      .select('id, funder_name, grant_title, deadline, project_id, pipeline_statuses(name, is_terminal)')
      .eq('user_id', pref.user_id)
      .not('deadline', 'is', null));

    if (error) { sanitiseError(error); continue; }

    for (const grant of grants) {
      if ((grant as any).pipeline_statuses?.is_terminal) continue;

      const deadline = new Date(grant.deadline);
      const daysUntil = Math.ceil((deadline.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

      if (daysUntil < 0 || !reminderDays.includes(daysUntil)) continue;

      // Check if already queued
      const { data: existing } = await supabase
        .from('notification_queue')
        .select('id')
        .eq('user_id', pref.user_id)
        .eq('type', 'deadline_reminder')
        .contains('payload', { grant_id: grant.id, deadline: grant.deadline, days_until: daysUntil })
        .limit(1);

      if (existing && existing.length > 0) continue;

      // Queue the notification
      await supabase.from('notification_queue').insert({
        user_id: pref.user_id,
        email,
        type: 'deadline_reminder',
        payload: {
          grant_id: grant.id,
          grant_name: grant.grant_title || grant.funder_name,
          funder_name: grant.funder_name,
          deadline: grant.deadline,
          days_until: daysUntil,
          project_id: grant.project_id,
          link: `https://fundermatch.org/projects/${grant.project_id}/tracker`,
        },
        scheduled_for: new Date().toISOString(),
      });
      scheduled++;
    }
  }

  return scheduled;
}

// FM-IC-NTF-001: Email when new matching funders are found.
//
// Instrumentl emails saved-search subscribers when fresh opportunities match.
// FunderMatch already computes per-project matches into `project_matches` and
// exposes a "New match alerts" toggle (notification_preferences.realtime_matches),
// but nothing ever delivered the email. This scheduler closes that gap:
//   * Only users with realtime_matches AND email enabled are considered.
//   * Only high-scoring matches (>= NEW_MATCH_MIN_SCORE) are alert-worthy.
//   * A per-(project, funder) ledger (project_match_notifications) guarantees a
//     funder is only alerted once, even though project_matches is wiped and
//     re-inserted on every recompute.
//   * One concise digest email is queued per project, summarising up to a few
//     top new funders plus an overflow count.
const NEW_MATCH_MIN_SCORE = 70;
const NEW_MATCH_MAX_LISTED = 5;

async function scheduleNewMatchNotifications(supabase: any): Promise<number> {
  const { data: prefs, error: prefsError } = await allRows(supabase
    .from('notification_preferences')
    .select('id, user_id, realtime_matches')
    .eq('email_enabled', true)
    .eq('realtime_matches', true));

  if (prefsError) { sanitiseError(prefsError); return 0; }

  let scheduled = 0;

  for (const pref of prefs) {
    const { data: userData } = await supabase.auth.admin.getUserById(pref.user_id);
    if (!userData?.user?.email) continue;
    const email = userData.user.email;

    // Projects owned by this user.
    const { data: projects, error: projectsError } = await allRows(supabase
      .from('projects')
      .select('id, name')
      .eq('user_id', pref.user_id));

    if (projectsError) { sanitiseError(projectsError); continue; }

    for (const project of projects) {
      // Candidate high-scoring matches for this project.
      const { data: matches, error: matchesError } = await allRows(supabase
        .from('project_matches')
        .select('id, funder_ein, funder_name, match_score')
        .eq('project_id', project.id)
        .gte('match_score', NEW_MATCH_MIN_SCORE));

      if (matchesError) { sanitiseError(matchesError); continue; }
      if (matches.length === 0) continue;
      matches.sort((a, b) => b.match_score - a.match_score);

      // Which funders has the user already been alerted about?
      const { data: alreadyNotified, error: notifiedError } = await allRows(supabase
        .from('project_match_notifications')
        .select('id, funder_ein')
        .eq('project_id', project.id));

      // Without them, every match would look new
      if (notifiedError) { sanitiseError(notifiedError); continue; }

      const seen = new Set(alreadyNotified.map((r: any) => r.funder_ein));
      const fresh = matches.filter((m: any) => m.funder_ein && !seen.has(m.funder_ein));
      if (fresh.length === 0) continue;

      const listed = fresh.slice(0, NEW_MATCH_MAX_LISTED).map((m: any) => ({
        funder_ein: m.funder_ein,
        funder_name: m.funder_name || m.funder_ein,
        match_score: m.match_score,
      }));

      // Queue one digest notification for this project.
      await supabase.from('notification_queue').insert({
        user_id: pref.user_id,
        email,
        type: 'new_match',
        payload: {
          project_id: project.id,
          project_name: project.name,
          new_count: fresh.length,
          top_matches: listed,
          link: `https://fundermatch.org/projects/${project.id}`,
        },
        scheduled_for: new Date().toISOString(),
      });

      // Stamp the ledger so we never re-alert these funders.
      const ledgerRows = fresh.map((m: any) => ({
        project_id: project.id,
        funder_ein: m.funder_ein,
        match_score: m.match_score ?? null,
      }));
      await supabase
        .from('project_match_notifications')
        .upsert(ledgerRows, { onConflict: 'project_id,funder_ein', ignoreDuplicates: true });

      scheduled++;
    }
  }

  return scheduled;
}

async function scheduleTaskReminders(supabase: any): Promise<number> {
  const { data: prefs, error: prefsError } = await allRows(supabase
    .from('notification_preferences')
    .select('id, user_id, task_reminders')
    .eq('email_enabled', true));

  if (prefsError) { sanitiseError(prefsError); return 0; }

  let scheduled = 0;
  const today = new Date();

  for (const pref of prefs) {
    const reminderDays: number[] = pref.task_reminders || [1];

    const { data: userData } = await supabase.auth.admin.getUserById(pref.user_id);
    if (!userData?.user?.email) continue;
    const email = userData.user.email;

    const { data: tasks, error } = await allRows(supabase
      .from('tasks')
      .select('id, title, due_date, tracked_grant_id, project_id, tracked_grants(funder_name)')
      .or(`user_id.eq.${pref.user_id},assignee_user_id.eq.${pref.user_id}`)
      .neq('status', 'done')
      .not('due_date', 'is', null));

    if (error) { sanitiseError(error); continue; }

    for (const task of tasks) {
      const dueDate = new Date(task.due_date);
      const daysUntil = Math.ceil((dueDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

      if (daysUntil < 0 || !reminderDays.includes(daysUntil)) continue;

      const { data: existing } = await supabase
        .from('notification_queue')
        .select('id')
        .eq('user_id', pref.user_id)
        .eq('type', 'task_reminder')
        .contains('payload', { task_id: task.id, due_date: task.due_date, days_until: daysUntil })
        .limit(1);

      if (existing && existing.length > 0) continue;

      await supabase.from('notification_queue').insert({
        user_id: pref.user_id,
        email,
        type: 'task_reminder',
        payload: {
          task_id: task.id,
          task_title: task.title,
          grant_name: (task as any).tracked_grants?.funder_name,
          due_date: task.due_date,
          days_until: daysUntil,
          link: `https://fundermatch.org/projects/${task.project_id}/tracker`,
        },
        scheduled_for: new Date().toISOString(),
      });
      scheduled++;
    }
  }

  return scheduled;
}

/** The most emails one run sends. */
const PER_RUN = 100;

/** Send what is waiting, longest first. What is out of date doesn't count. */
async function processQueue(supabase: any): Promise<number> {
  const now = new Date();
  const { data: pending, error } = await allRows(supabase
    .from('notification_queue')
    .select('*')
    .is('sent_at', null)
    .lte('scheduled_for', now.toISOString())
    .gte('scheduled_for', new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString())
    .lt('retry_count', 3));
  if (error) throw error;
  if (pending.length === 0) return 0;
  pending.sort((a: any, b: any) => Date.parse(a.scheduled_for) - Date.parse(b.scheduled_for));

  // Someone may have turned emails off since theirs was queued
  const { data: off, error: offError } = await allRows(supabase
    .from('notification_preferences')
    .select('id, user_id')
    .eq('email_enabled', false));
  if (offError) throw offError;
  const emailsOff = new Set(off.map((p: any) => p.user_id));

  let processed = 0;
  let tried = 0;
  const startOfToday = new Date(now.toISOString().slice(0, 10));

  for (const notification of pending) {
    if (tried === PER_RUN) break;
    if (emailsOff.has(notification.user_id)) continue;
    // A reminder says how many days are left, so one queued on an earlier day (UTC) is out of date
    const isReminder = ['deadline_reminder', 'task_reminder', 'address_reminder', 'report_reminder'].includes(notification.type);
    if (isReminder && new Date(notification.scheduled_for) < startOfToday) continue;
    let payload;
    try {
      payload = await currentPayload(supabase, notification);
    } catch (err) {
      console.error(`Could not check notification ${notification.id}:`, err);
      continue;
    }
    if (!payload) continue;
    // Claimed before it is sent, so no other run and no failed update sends it twice
    const { data: claimed, error: claimError } = await supabase
      .from('notification_queue')
      .update({ sent_at: new Date().toISOString() })
      .eq('id', notification.id)
      .is('sent_at', null)
      .select('id');
    if (claimError) throw claimError;
    if (claimed.length === 0) continue;
    tried++;

    try {
      await sendEmail({ ...notification, payload });
      processed++;
    } catch (err: any) {
      console.error(`Failed to send notification ${notification.id}:`, err.message);
      const { error: retryError } = await supabase
        .from('notification_queue')
        .update({
          sent_at: null,
          error: err.message,
          retry_count: notification.retry_count + 1,
        })
        .eq('id', notification.id);
      if (retryError) console.error(`Could not queue notification ${notification.id} again:`, retryError.message);
    }
  }

  return processed;
}

async function sendEmail(notification: any): Promise<void> {
  if (!MAILGUN_API_KEY) {
    throw new Error('MAILGUN_API_KEY is not set');
  }

  const { type, email, payload } = notification;
  const { subject, html } = notificationEmail(type, payload);

  // Mailgun API — multipart form data
  const formData = new FormData();
  formData.append('from', 'FunderMatch <notifications@' + MAILGUN_DOMAIN + '>');
  formData.append('to', email);
  formData.append('subject', subjectLine(subject));
  formData.append('html', html);

  const response = await fetch(
    `https://api.mailgun.net/v3/${MAILGUN_DOMAIN}/messages`,
    {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + btoa('api:' + MAILGUN_API_KEY),
      },
      body: formData,
    },
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Mailgun error: ${response.status} ${text}`);
  }
}
