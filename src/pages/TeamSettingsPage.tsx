import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle, ChevronDown, ChevronRight, FolderOpen, Loader, UserPlus, X } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { getEdgeFunctionHeaders } from '../lib/supabase';
import { SUPABASE_URL } from '../lib/supabaseProject';
import NavBar from '../components/NavBar';

const TEAM_INVITE_URL = `${SUPABASE_URL}/functions/v1/team-invite`;

type Role = 'owner' | 'admin' | 'editor' | 'viewer' | 'partner';
type Access = Record<string, 'view' | 'edit'>;

interface Member {
  user_id: string;
  email: string;
  display_name: string | null;
  organization_name: string | null;
  role: Role;
  partner_org_name: string | null;
  partner_type: string | null;
  created_at: string | null;
  projects: { id: string; name: string; grant_count: number }[];
  access: Access;
}

interface Invitation {
  id: string;
  email: string;
  role: Role;
  expires_at: string;
}

const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner', admin: 'Admin', editor: 'Editor', viewer: 'Viewer', partner: 'External partner',
};
const PARTNER_TYPES: Record<string, string> = {
  fiscal_sponsor: 'Fiscal sponsor', consultant: 'Consultant or grant writer', evaluator: 'Evaluator',
  board_advisor: 'Board or advisor', program_partner: 'Program partner', other: 'Other',
};
const PERMISSIONS: [string, boolean, boolean, boolean, boolean | string][] = [
  ['See projects, grants and tasks', true, true, true, 'Chosen projects'],
  ['Add, edit and remove grants and tasks', true, true, false, 'Where you allow it'],
  ['Invite and remove people, change roles', true, false, false, false],
  ['Own projects are shared with the team', true, true, true, false],
];

const field = 'w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-4 py-2.5 text-white text-sm focus:outline-hidden focus:border-blue-500';
const primary = 'px-5 py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg text-sm font-medium transition-colors';
const secondary = 'px-3 py-1.5 border border-[#30363d] rounded-lg text-xs text-gray-300 hover:text-white hover:border-[#484f58] transition-colors disabled:opacity-50';
const heading = 'text-sm font-semibold text-gray-400 uppercase tracking-wider mb-3';

const nameOf = (m: Member) => m.display_name || m.email.split('@')[0];
const formatDate = (date: string) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

async function call(method: string, body?: object, query = '') {
  const headers = await getEdgeFunctionHeaders();
  const res = await fetch(TEAM_INVITE_URL + query, {
    method,
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Something went wrong. Try again.');
  return data;
}

function PartnerProjects({ partner, projects, busy, onSave }: {
  partner: Member;
  projects: Member['projects'];
  busy: boolean;
  onSave: (access: Access) => void;
}) {
  const [access, setAccess] = useState<Access>(partner.access);
  if (projects.length === 0) return <p className="text-sm text-gray-400">The team has no projects to share yet.</p>;
  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-400">Choose what {nameOf(partner)} can open.</p>
      {projects.map((project) => (
        <div key={project.id} className="flex items-center gap-3">
          <label htmlFor={`access-${partner.user_id}-${project.id}`} className="flex-1 min-w-0 truncate text-sm text-white">{project.name}</label>
          <select
            id={`access-${partner.user_id}-${project.id}`}
            value={access[project.id] ?? ''}
            onChange={(e) => {
              const { [project.id]: _old, ...rest } = access;
              setAccess(e.target.value ? { ...rest, [project.id]: e.target.value as 'view' | 'edit' } : rest);
            }}
            className="bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-1.5 text-white text-sm"
          >
            <option value="">No access</option>
            <option value="view">Can view</option>
            <option value="edit">Can edit grants and tasks</option>
          </select>
        </div>
      ))}
      <button onClick={() => onSave(access)} disabled={busy} className={primary}>Save projects</button>
    </div>
  );
}

function RoleChooser({ role, busy, onSave }: { role: Role; busy: boolean; onSave: (role: string) => void }) {
  const [chosen, setChosen] = useState<string>(role);
  return (
    <span className="flex items-center gap-2">
      <label className="flex items-center gap-2 text-xs text-gray-400">
        Role
        <select value={chosen} onChange={(e) => setChosen(e.target.value)}
          className="bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-1.5 text-white text-sm">
          <option value="admin">Admin</option>
          <option value="editor">Editor</option>
          <option value="viewer">Viewer</option>
        </select>
      </label>
      <button onClick={() => onSave(chosen)} disabled={busy || chosen === role} className={secondary}>Save role</button>
    </span>
  );
}

export default function TeamSettingsPage() {
  const { user, loading } = useAuth();
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [myRole, setMyRole] = useState<Role>('viewer');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [inviting, setInviting] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [partnerOrg, setPartnerOrg] = useState('');
  const [partnerType, setPartnerType] = useState('');
  const [expanded, setExpanded] = useState('');
  const [confirming, setConfirming] = useState('');

  useEffect(() => {
    document.title = 'Team Settings | FunderMatch';
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (desc) desc.content = 'Manage team members, roles, and access for your FunderMatch workspace.';
  }, []);

  const load = useCallback(async () => {
    const data = await call('GET');
    setMembers(data.members);
    setInvitations(data.invitations);
    setMyRole(data.my_role);
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!loading && user) load().catch((err: Error) => setError(err.message));
  }, [loading, user?.id, load]);

  // Make one change, then show the team as it now is
  const change = async (done: string, request: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await request();
      setMessage(done);
      setConfirming('');
      await load();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    const sent = await change(`Invitation sent to ${email.trim()}`, () => call('POST', {
      email, role, ...(role === 'partner' && { partner_org_name: partnerOrg, partner_type: partnerType }),
    }));
    if (sent) {
      setEmail('');
      setPartnerOrg('');
      setPartnerType('');
      setInviting(false);
    }
  };

  if (loading) return null;

  const manages = myRole === 'owner' || myRole === 'admin';
  const owner = members.find((m) => m.role === 'owner');
  const teamProjects = members.flatMap((m) => m.projects);

  return (
    <div className="min-h-screen bg-[#0d1117] text-white">
      <NavBar />
      <main id="main-content" className="max-w-5xl mx-auto px-4 sm:px-6 pt-8 pb-12">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold">Team</h1>
            <p className="text-gray-400 text-sm mt-1">
              {myRole === 'owner' || !owner
                ? 'People you invite share their projects with you, and see yours.'
                : `You are in ${owner.email}'s team.`}
            </p>
          </div>
          {loaded && manages && (
            <button onClick={() => setInviting(!inviting)} aria-expanded={inviting} className={`${primary} flex items-center gap-2 self-start sm:self-auto`}>
              <UserPlus size={16} /> Invite someone
            </button>
          )}
        </div>

        {error && <p role="alert" className="mb-6 p-4 bg-red-900/20 border border-red-800 rounded-lg text-red-300 text-sm">{error}</p>}
        <p role="status" className={message ? 'mb-6 p-4 bg-green-900/20 border border-green-800 rounded-lg text-green-300 text-sm' : 'sr-only'}>{message}</p>

        {inviting && (
          <form onSubmit={invite} className="mb-8 bg-[#161b22] border border-[#30363d] rounded-lg p-6">
            <h2 className="text-lg font-semibold mb-2">Invite someone</h2>
            <p className="text-sm text-gray-400 mb-5">
              We'll email them a link that is open for 7 days. They join when they accept it, signed in with this address.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-5">
              <div>
                <label htmlFor="invite-email" className="block text-xs text-gray-400 mb-1.5">Email address</label>
                <input id="invite-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
                  placeholder="colleague@organization.org" className={`${field} placeholder-gray-500`} autoFocus />
              </div>
              <div>
                <label htmlFor="invite-role" className="block text-xs text-gray-400 mb-1.5">Role</label>
                <select id="invite-role" value={role} onChange={(e) => setRole(e.target.value as Role)} className={field}>
                  <option value="admin">Admin: edits, and manages the team</option>
                  <option value="editor">Editor: edits grants and tasks</option>
                  <option value="viewer">Viewer: sees everything, edits nothing</option>
                  <option value="partner">External partner: only projects you choose</option>
                </select>
              </div>
              {role === 'partner' && (
                <>
                  <div>
                    <label htmlFor="invite-partner-org" className="block text-xs text-gray-400 mb-1.5">Partner organization (optional)</label>
                    <input id="invite-partner-org" value={partnerOrg} onChange={(e) => setPartnerOrg(e.target.value)} maxLength={200} className={field} />
                  </div>
                  <div>
                    <label htmlFor="invite-partner-type" className="block text-xs text-gray-400 mb-1.5">Partner type (optional)</label>
                    <select id="invite-partner-type" value={partnerType} onChange={(e) => setPartnerType(e.target.value)} className={field}>
                      <option value="">Select…</option>
                      {Object.entries(PARTNER_TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </div>
                  <p className="sm:col-span-2 text-sm text-gray-400">Once they join, open them in the list below to choose their projects.</p>
                </>
              )}
            </div>
            <div className="flex items-center gap-4">
              <button type="submit" disabled={busy} className={primary}>{busy ? 'Sending...' : 'Send invitation'}</button>
              <button type="button" onClick={() => setInviting(false)} className="text-sm text-gray-400 hover:text-white">Cancel</button>
            </div>
          </form>
        )}

        {!loaded && !error && (
          <div className="flex items-center justify-center gap-3 py-20 text-gray-400 text-sm">
            <Loader size={20} className="animate-spin" /> Loading your team...
          </div>
        )}

        {loaded && (
          <>
            <section className="mb-8">
              <h2 className={heading}>People</h2>
              <ul className="bg-[#161b22] border border-[#30363d] rounded-lg divide-y divide-[#30363d]">
                {members.map((member) => {
                  const isMe = member.user_id === user?.id;
                  const open = expanded === member.user_id;
                  return (
                    <li key={member.user_id}>
                      <button
                        onClick={() => { setExpanded(open ? '' : member.user_id); setConfirming(''); }}
                        aria-expanded={open}
                        className="w-full flex items-center gap-4 p-4 text-left hover:bg-white/2"
                      >
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm font-medium text-white truncate">{nameOf(member)}{isMe && ' (you)'}</span>
                          <span className="block text-xs text-gray-400 truncate">
                            {[member.email, member.partner_org_name].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        <span className="text-xs text-gray-300 shrink-0">{ROLE_LABELS[member.role]}</span>
                        {open ? <ChevronDown size={16} className="text-gray-400 shrink-0" /> : <ChevronRight size={16} className="text-gray-400 shrink-0" />}
                      </button>

                      {open && (
                        <div className="px-4 pb-5 space-y-5">
                          {member.role === 'partner' ? (
                            manages && (
                              <PartnerProjects partner={member} projects={teamProjects} busy={busy}
                                onSave={(access) => change('Projects saved', () => call('PUT', { member_id: member.user_id, access }))} />
                            )
                          ) : myRole !== 'partner' && (
                            member.projects.length > 0 ? (
                              <ul className="space-y-1">
                                {member.projects.map((project) => (
                                  <li key={project.id}>
                                    <Link to={`/projects/${project.id}`} className="flex items-center gap-2 py-1.5 text-sm text-gray-300 hover:text-white">
                                      <FolderOpen size={14} className="text-blue-400 shrink-0" />
                                      <span className="truncate">{project.name}</span>
                                      <span className="text-xs text-gray-400 shrink-0">{project.grant_count} grant{project.grant_count === 1 ? '' : 's'}</span>
                                    </Link>
                                  </li>
                                ))}
                              </ul>
                            ) : <p className="text-sm text-gray-400">No projects yet.</p>
                          )}

                          {(member.created_at || member.organization_name || member.partner_type) && (
                            <p className="text-xs text-gray-400">
                              {[
                                member.created_at && `Joined ${formatDate(member.created_at)}`,
                                member.organization_name,
                                member.partner_type && PARTNER_TYPES[member.partner_type],
                              ].filter(Boolean).join(' · ')}
                            </p>
                          )}

                          {member.role !== 'owner' && (manages || isMe) && (
                            <div className="flex flex-wrap items-center gap-3">
                              {manages && !isMe && member.role !== 'partner' && (
                                <RoleChooser role={member.role} busy={busy}
                                  onSave={(role) => change('Role changed', () => call('PUT', { member_id: member.user_id, role }))} />
                              )}
                              {confirming === member.user_id ? (
                                <>
                                  <span className="text-xs text-gray-300">
                                    {member.role === 'partner'
                                      ? `${isMe ? 'You' : nameOf(member)} will lose access to the team's projects.`
                                      : isMe
                                      ? "You'll stop seeing the team's projects, and they'll stop seeing yours."
                                      : `${nameOf(member)} and the team will stop seeing each other's projects.`}
                                  </span>
                                  <button disabled={busy}
                                    onClick={() => (isMe
                                      ? change('You left the team', () => call('POST', { action: 'leave' }))
                                      : change('Removed from the team', () => call('PUT', { member_id: member.user_id, action: 'remove' })))}
                                    className="px-3 py-1.5 bg-red-600 hover:bg-red-700 rounded-lg text-xs text-white font-medium disabled:opacity-50">
                                    {isMe ? 'Leave' : 'Remove'}
                                  </button>
                                  <button onClick={() => setConfirming('')} className="text-xs text-gray-400 hover:text-white">Cancel</button>
                                </>
                              ) : (
                                <button onClick={() => setConfirming(member.user_id)} className={secondary}>
                                  {isMe ? 'Leave the team' : 'Remove from the team'}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {members.length === 1 && <p className="text-sm text-gray-400 mt-3">Nobody else is in your team yet.</p>}
            </section>

            {invitations.length > 0 && (
              <section className="mb-8">
                <h2 className={heading}>Invitations sent</h2>
                <ul className="bg-[#161b22] border border-[#30363d] rounded-lg divide-y divide-[#30363d]">
                  {invitations.map((invitation) => (
                    <li key={invitation.id} className="flex items-center gap-4 p-4">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-white truncate">{invitation.email}</p>
                        <p className="text-xs text-gray-400 mt-0.5">
                          {ROLE_LABELS[invitation.role]} · {new Date(invitation.expires_at) < new Date() ? 'Expired' : `Open until ${formatDate(invitation.expires_at)}`}
                        </p>
                      </div>
                      <button disabled={busy} className={secondary} aria-label={`Cancel the invitation to ${invitation.email}`}
                        onClick={() => change('Invitation cancelled', () => call('DELETE', undefined, `?id=${invitation.id}`))}>
                        Cancel
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {myRole !== 'partner' && (
              <section>
                <h2 className={heading}>What each role can do</h2>
                <div tabIndex={0} role="region" aria-label="What each role can do" className="bg-[#161b22] border border-[#30363d] rounded-lg relative overflow-x-auto">
                  <table className="w-full text-sm">
                    <caption className="sr-only">What each role can do</caption>
                    <thead>
                      <tr className="border-b border-[#30363d] text-xs text-gray-400">
                        <th scope="col" className="text-left px-4 py-3 font-semibold"><span className="sr-only">Permission</span></th>
                        {['Admin', 'Editor', 'Viewer', 'Partner'].map((name) => <th key={name} scope="col" className="px-3 py-3 font-semibold">{name}</th>)}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#30363d]">
                      {PERMISSIONS.map(([permission, ...allowed]) => (
                        <tr key={permission}>
                          <th scope="row" className="text-left font-normal px-4 py-2.5 text-gray-300">{permission}</th>
                          {allowed.map((value, i) => (
                            <td key={i} className="text-center px-3 py-2.5 text-xs text-gray-300">
                              {typeof value === 'string' ? value : value
                                ? <CheckCircle size={14} className="inline text-green-400" aria-label="Yes" />
                                : <X size={14} className="inline text-gray-600" aria-label="No" />}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-400 mt-3">
                  Project settings, share links, AI drafts, reference documents and post-award requirements stay with whoever created the project.
                </p>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
