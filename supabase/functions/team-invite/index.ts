// Teams: invitations, who is in the team, and what they may do.
//
// Someone joins only by accepting an invitation, signed in with the address it
// was sent to. A team belongs to one person, its owner; org_members holds
// everyone else in it (migration 20261224050000). Membership changes go
// through that migration's functions, which only the service role can call,
// so every branch here checks the caller first.

import { adminClient, authFromRequest, statusForAuthError } from "../_shared/auth.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { escapeHtml, isEmailAddress, subjectLine } from "../_shared/email_text.ts";
import { actorEmail, notify } from "../_shared/notify.ts";

const MAILGUN_API_KEY = Deno.env.get('MAILGUN_API_KEY') || '';
const MAILGUN_DOMAIN = Deno.env.get('MAILGUN_DOMAIN') || 'mg.fundermatch.org';
const DAY = 24 * 60 * 60;

const ROLES: Record<string, string> = {
  admin: 'an admin',
  editor: 'an editor',
  viewer: 'a viewer',
  partner: 'an external partner',
};
const PARTNER_TYPES = ['fiscal_sponsor', 'consultant', 'evaluator', 'board_advisor', 'program_partner', 'other'];

const NOT_JOINED: Record<string, [string, number]> = {
  not_found: ["This invitation isn't open any more. Ask for a new one.", 404],
  other_email: ['This invitation was sent to a different email address. Sign in with that address to accept it.', 403],
  in_a_team: ['You are already in a team. Leave it on the Team page first, then accept.', 409],
  owns_a_team: ['You have a team of your own. Remove its members on the Team page first, then accept.', 409],
};

function json(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(req.headers.get('origin'), { methods: 'GET, POST, PUT, DELETE, OPTIONS' }),
      'Content-Type': 'application/json',
    },
  });
}

// deno-lint-ignore no-explicit-any
type Db = any;

/** The team someone is in and their role there. Someone in nobody else's team owns their own. */
async function teamOf(supabase: Db, userId: string): Promise<{ owner: string; role: string }> {
  const { data, error } = await supabase
    .from('org_members').select('team_owner, role').eq('user_id', userId).eq('status', 'active').maybeSingle();
  if (error) throw error;
  return data ? { owner: data.team_owner, role: data.role } : { owner: userId, role: 'owner' };
}

const isAdmin = (role: string) => role === 'owner' || role === 'admin';

async function emailOf(supabase: Db, userId: string): Promise<string> {
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  if (error) throw error;
  return data.user.email ?? '';
}

async function withinLimit(supabase: Db, key: string, limit: number): Promise<boolean> {
  const { data, error } = await supabase.rpc('check_rate_limit', { p_key: key, p_limit: limit, p_window_seconds: DAY });
  if (error) throw error;
  return data !== false;
}

async function emailInvitation(to: string, inviter: string, role: string, token: string): Promise<void> {
  if (!MAILGUN_API_KEY) throw new Error('MAILGUN_API_KEY is not set');
  const link = `https://fundermatch.org/team/accept/${token}`;
  const form = new FormData();
  form.append('from', `FunderMatch <notifications@${MAILGUN_DOMAIN}>`);
  form.append('to', to);
  form.append('subject', subjectLine(`${inviter} invited you to their FunderMatch team`));
  form.append('o:tracking', 'no');
  form.append('html', `
    <h2>Join a team on FunderMatch</h2>
    <p>${escapeHtml(inviter)} invited you to work on grants together, as ${ROLES[role]}.</p>
    <p><a href="${link}" style="display:inline-block;padding:12px 24px;background:#2563eb;color:white;text-decoration:none;border-radius:6px;">See the invitation</a></p>
    <p>Sign in with this email address to accept. If you don't have an account yet, create one with this address, then open this link again.</p>
    <p style="color:#6b7280;font-size:12px;">The invitation is open for 7 days. If you don't know this person, ignore this email and nothing happens.</p>
  `);
  const response = await fetch(`https://api.mailgun.net/v3/${MAILGUN_DOMAIN}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa('api:' + MAILGUN_API_KEY) },
    body: form,
  });
  if (!response.ok) throw new Error(`Mailgun error: ${response.status} ${await response.text()}`);
}

async function listTeam(supabase: Db, userId: string) {
  const me = await teamOf(supabase, userId);
  let query = supabase
    .from('org_members').select('user_id, role, partner_org_name, partner_type, created_at')
    .eq('team_owner', me.owner).eq('status', 'active').order('created_at');
  // A partner sees whose team it is, not who else is in it
  if (me.role === 'partner') query = query.eq('user_id', userId);
  const { data: rows, error } = await query;
  if (error) throw error;
  const people = [{ user_id: me.owner, role: 'owner', partner_org_name: null, partner_type: null, created_at: null }, ...rows];

  const ids = people.map((p) => p.user_id);
  const sharing = me.role === 'partner' ? [] : people.filter((p) => p.role !== 'partner').map((p) => p.user_id);
  const partners = isAdmin(me.role) ? people.filter((p) => p.role === 'partner').map((p) => p.user_id) : [];
  const [emails, profiles, projects, access, invitations] = await Promise.all([
    Promise.all(ids.map((id) => emailOf(supabase, id))),
    supabase.from('user_profiles').select('id, display_name, organization_name').in('id', ids),
    supabase.from('projects').select('id, name, user_id, updated_at, tracked_grants(count)')
      .in('user_id', sharing).order('updated_at', { ascending: false }),
    supabase.from('project_access').select('project_id, user_id, permission').in('user_id', partners),
    isAdmin(me.role)
      ? supabase.from('invitations').select('id, email, role, created_at, expires_at')
        .eq('team_owner', me.owner).eq('status', 'pending').order('created_at')
      : { data: [], error: null },
  ]);
  for (const result of [profiles, projects, access, invitations]) if (result.error) throw result.error;

  const members = people.map((person, i) => {
    const profile = profiles.data.find((p: { id: string }) => p.id === person.user_id);
    return {
      ...person,
      email: emails[i],
      display_name: profile?.display_name ?? null,
      organization_name: profile?.organization_name ?? null,
      projects: projects.data
        .filter((p: { user_id: string }) => p.user_id === person.user_id)
        // deno-lint-ignore no-explicit-any
        .map((p: any) => ({ id: p.id, name: p.name, updated_at: p.updated_at, grant_count: p.tracked_grants[0]?.count ?? 0 })),
      access: Object.fromEntries(
        access.data
          .filter((a: { user_id: string }) => a.user_id === person.user_id)
          .map((a: { project_id: string; permission: string }) => [a.project_id, a.permission === 'view' ? 'view' : 'edit']),
      ),
    };
  });
  return { my_role: me.role, members, invitations: invitations.data };
}

// deno-lint-ignore no-explicit-any
async function invite(req: Request, supabase: Db, userId: string, body: any) {
  const me = await teamOf(supabase, userId);
  if (!isAdmin(me.role)) return json(req, { error: 'Only the owner and admins can invite people' }, 403);

  const email = String(body.email ?? '').trim().toLowerCase();
  const role = body.role ?? 'editor';
  if (!isEmailAddress(email)) return json(req, { error: 'Enter one email address' }, 400);
  if (!Object.hasOwn(ROLES, role)) return json(req, { error: 'Choose a role' }, 400);
  const partner = role === 'partner'
    ? {
      partner_org_name: String(body.partner_org_name ?? '').trim().slice(0, 200) || null,
      partner_type: PARTNER_TYPES.includes(body.partner_type) ? body.partner_type : null,
    }
    : {};

  const { data: rows, error: rowsError } = await supabase
    .from('org_members').select('user_id').eq('team_owner', me.owner);
  if (rowsError) throw rowsError;
  const emails = await Promise.all([me.owner, ...rows.map((r: { user_id: string }) => r.user_id)].map((id) => emailOf(supabase, id)));
  if (emails.some((e) => e.toLowerCase() === email)) return json(req, { error: 'This person is already in the team' }, 409);

  if (!await withinLimit(supabase, `team-invite:${userId}`, 20) || !await withinLimit(supabase, `team-invite-to:${email}`, 5)) {
    return json(req, { error: 'Too many invitations today. Try again tomorrow.' }, 429);
  }

  const { error: expireError } = await supabase
    .from('invitations').update({ status: 'expired' })
    .eq('team_owner', me.owner).eq('email', email).eq('status', 'pending').lt('expires_at', new Date().toISOString());
  if (expireError) throw expireError;
  const { data: created, error } = await supabase
    .from('invitations').insert({ email, role, invited_by: userId, team_owner: me.owner, ...partner })
    .select('id, token').single();
  if (error?.code === '23505') return json(req, { error: 'This person already has an open invitation' }, 409);
  if (error) throw error;

  try {
    await emailInvitation(email, await emailOf(supabase, userId), role, created.token);
  } catch (err) {
    console.error('team-invite: email not sent:', err);
    const { error: revokeError } = await supabase.from('invitations').update({ status: 'revoked' }).eq('id', created.id);
    if (revokeError) console.error('team-invite: could not revoke the unsent invitation:', revokeError);
    return json(req, { error: "The invitation email couldn't be sent. Try again." }, 502);
  }
  return json(req, { success: true }, 201);
}

/** What the person is asked to accept, for the address it was sent to only. */
async function preview(req: Request, supabase: Db, userId: string, token: string) {
  const { data, error } = await supabase
    .from('invitations').select('email, role, invited_by, expires_at')
    .eq('token', token).eq('status', 'pending').gt('expires_at', new Date().toISOString()).maybeSingle();
  if (error) throw error;
  const problem = !data
    ? 'not_found'
    : (await emailOf(supabase, userId)).toLowerCase() !== data.email.toLowerCase()
    ? 'other_email'
    : null;
  if (problem) return json(req, { error: NOT_JOINED[problem][0] }, NOT_JOINED[problem][1]);
  return json(req, { inviter_email: await emailOf(supabase, data.invited_by), role: data.role });
}

/** Tell the owner and admins that someone joined. They have already, so nothing here may fail the request. */
async function notifyJoined(supabase: Db, userId: string): Promise<void> {
  try {
    const team = await teamOf(supabase, userId);
    const { data: admins, error } = await supabase
      .from('org_members').select('user_id').eq('team_owner', team.owner).eq('role', 'admin').eq('status', 'active').neq('user_id', userId);
    if (error) throw error;
    await notify(
      supabase,
      [team.owner, ...admins.map((a: { user_id: string }) => a.user_id)],
      'team_member_joined',
      'team_member_joined',
      { member_id: userId },
      { member: await actorEmail(supabase, userId), role: ROLES[team.role], link: 'https://fundermatch.org/settings/team' },
    );
  } catch (err) {
    console.error('team-invite: could not tell the team someone joined:', err);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return json(req, 'ok');

  let userId: string;
  try {
    ({ userId } = await authFromRequest(req));
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Missing Authorization';
    return json(req, { error: message }, statusForAuthError(message));
  }

  try {
    const supabase = adminClient();
    if (req.method === 'GET') return json(req, await listTeam(supabase, userId));

    if (req.method === 'DELETE') {
      const id = new URL(req.url).searchParams.get('id');
      const me = await teamOf(supabase, userId);
      if (!isAdmin(me.role)) return json(req, { error: 'Only the owner and admins can cancel invitations' }, 403);
      const { data, error } = await supabase
        .from('invitations').update({ status: 'revoked' })
        .eq('id', id).eq('team_owner', me.owner).eq('status', 'pending').select('id');
      if (error) throw error;
      return data.length ? json(req, { success: true }) : json(req, { error: 'Invitation not found' }, 404);
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return json(req, { error: 'Invalid request' }, 400);

    if (req.method === 'POST') {
      const token = String(body.token ?? '');
      if (body.action === 'preview') return await preview(req, supabase, userId, token);
      if (body.action === 'accept') {
        const { data, error } = await supabase.rpc('accept_team_invitation', { _token: token, _uid: userId });
        if (error) throw error;
        if (data === 'joined') {
          await notifyJoined(supabase, userId);
          return json(req, { success: true });
        }
        return json(req, { error: NOT_JOINED[data][0] }, NOT_JOINED[data][1]);
      }
      if (body.action === 'leave') {
        const me = await teamOf(supabase, userId);
        const { data, error } = await supabase.rpc('leave_team', { _uid: userId, _team: me.owner });
        if (error) throw error;
        return data ? json(req, { success: true }) : json(req, { error: 'You are not in a team' }, 409);
      }
      return await invite(req, supabase, userId, body);
    }

    if (req.method === 'PUT') {
      const me = await teamOf(supabase, userId);
      if (!isAdmin(me.role)) return json(req, { error: 'Only the owner and admins can manage the team' }, 403);
      const member = body.member_id;
      if (!member) return json(req, { error: 'member_id is required' }, 400);
      if (member === userId) return json(req, { error: "You can't change your own place in the team" }, 400);

      let result;
      if (body.action === 'remove') {
        result = await supabase.rpc('leave_team', { _uid: member, _team: me.owner });
      } else if (body.access && typeof body.access === 'object' && !Array.isArray(body.access)) {
        result = await supabase.rpc('set_partner_projects', { _uid: member, _team: me.owner, _access: body.access, _by: userId });
      } else if (['admin', 'editor', 'viewer'].includes(body.role)) {
        result = await supabase.rpc('change_team_role', { _uid: member, _team: me.owner, _role: body.role });
      } else {
        return json(req, { error: 'Nothing to change' }, 400);
      }
      if (result.error) throw result.error;
      return result.data ? json(req, { success: true }) : json(req, { error: 'Member not found' }, 404);
    }

    return json(req, { error: 'Method not allowed' }, 405);
  } catch (err) {
    console.error('team-invite error:', err);
    return json(req, { error: 'Something went wrong. Try again.' }, 500);
  }
});
