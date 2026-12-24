import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { getEdgeFunctionHeaders } from '../lib/supabase';
import { SUPABASE_URL } from '../lib/supabaseProject';
import NavBar from '../components/NavBar';

const TEAM_INVITE_URL = `${SUPABASE_URL}/functions/v1/team-invite`;

const WHAT_IT_MEANS: Record<string, string[]> = {
  admin: [
    "You can see the team's projects and edit their grants and tasks.",
    'You can invite and remove people and change their roles.',
  ],
  editor: ["You can see the team's projects and edit their grants and tasks."],
  viewer: ["You can see the team's projects, grants and tasks, but not edit them."],
  partner: [
    'You can open the projects the team chooses for you.',
    'The team can see your email address and profile. Your own projects stay private.',
  ],
};
const SHARED_BACK =
  'The team can see your own projects, grants and tasks, and your profile. The owner, admins and editors can also edit those grants and tasks, and the owner and admins can open your projects to external partners.';
const ROLE_NAMES: Record<string, string> = { admin: 'an admin', editor: 'an editor', viewer: 'a viewer', partner: 'an external partner' };

async function post(body: object) {
  const headers = await getEdgeFunctionHeaders();
  const res = await fetch(TEAM_INVITE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Something went wrong. Try again.');
  return data;
}

export default function AcceptInvitationPage() {
  const { token } = useParams<{ token: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [invitation, setInvitation] = useState<{ inviter_email: string; role: string } | null>(null);
  const [error, setError] = useState('');
  const [joining, setJoining] = useState(false);

  useEffect(() => {
    document.title = 'Team invitation | FunderMatch';
  }, []);

  useEffect(() => {
    if (!user) return;
    let current = true;
    setInvitation(null);
    setError('');
    post({ action: 'preview', token })
      .then((data) => { if (current) setInvitation(data); })
      .catch((err: Error) => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [token, user?.id]);

  const accept = async () => {
    setJoining(true);
    setError('');
    try {
      await post({ action: 'accept', token });
      navigate('/dashboard', { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setJoining(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0d1117] text-white">
      <NavBar />
      <main id="main-content" className="max-w-xl mx-auto px-4 sm:px-6 pt-10 pb-12">
        <h1 className="text-2xl font-bold mb-6">Team invitation</h1>
        {!invitation && !error && <p className="text-gray-400">Loading the invitation...</p>}
        {invitation && (
          <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6 space-y-4">
            <p>
              <strong className="break-all">{invitation.inviter_email}</strong> invited you to join their team as {ROLE_NAMES[invitation.role]}.
            </p>
            <ul className="list-disc pl-5 space-y-2 text-sm text-gray-300">
              {WHAT_IT_MEANS[invitation.role]?.map((line) => <li key={line}>{line}</li>)}
              {invitation.role !== 'partner' && <li>{SHARED_BACK}</li>}
              <li>You can leave at any time on the Team page.</li>
            </ul>
            <div className="flex flex-wrap items-center gap-4 pt-2">
              <button
                onClick={accept}
                disabled={joining}
                className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg text-sm font-medium transition-colors"
              >
                {joining ? 'Joining...' : 'Join the team'}
              </button>
              <Link to="/dashboard" className="text-sm text-gray-400 hover:text-white">Not now</Link>
            </div>
          </div>
        )}
        {error && (
          <div role="alert" className="mt-6 p-4 bg-red-900/20 border border-red-800 rounded-lg text-sm text-red-300 space-y-2">
            <p>{error}</p>
            {user?.email && <p className="text-gray-400 break-all">You are signed in as {user.email}.</p>}
          </div>
        )}
      </main>
    </div>
  );
}
