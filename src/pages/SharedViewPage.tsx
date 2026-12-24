import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import NavBar from '../components/NavBar';
import ScrollRegion from '../components/ScrollRegion';
import StatusPill from '../components/StatusPill';
import { showDay } from '../lib/day';
import { SUPABASE_URL } from '../lib/supabaseProject';

const SHARE_LINK_URL = `${SUPABASE_URL}/functions/v1/share-link`;

interface SharedGrant {
  id: string;
  funder_name: string;
  grant_title: string | null;
  deadline: string | null;
  awarded_amount: number | null;
  pipeline_statuses: { name: string; color: string } | null;
}

export default function SharedViewPage() {
  useEffect(() => {
    document.title = 'Shared View | FunderMatch';
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (desc) desc.content = 'A read-only shared view of a FunderMatch project or list.';
  }, []);

  const { token } = useParams<{ token: string }>();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (token) loadSharedData();
  }, [token]);

  const loadSharedData = async () => {
    try {
      const res = await fetch(`${SHARE_LINK_URL}?token=${token}`);
      if (!res.ok) {
        const err = await res.json();
        setError(err.error || 'Unable to load shared data');
        return;
      }
      setData(await res.json());
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  if (loading) return (
    <>
      <NavBar />
      <main id="main-content" className="min-h-screen bg-[#0d1117] text-white flex items-center justify-center">
        <div className="text-gray-400">Loading shared view...</div>
      </main>
    </>
  );

  if (error) return (
    <>
      <NavBar />
      <main id="main-content" className="min-h-screen bg-[#0d1117] text-white flex items-center justify-center">
        <div className="text-center">
          <h1 className="text-xl font-bold mb-2">Unable to Access</h1>
          <p className="text-gray-400">{error}</p>
          <a href="https://fundermatch.org" className="text-blue-400 hover:underline mt-4 inline-block">Go to FunderMatch</a>
        </div>
      </main>
    </>
  );

  const grants: SharedGrant[] = data?.grants || [];

  return (
    <>
      <NavBar />
      <div className="min-h-screen bg-[#0d1117] text-white">
      <main id="main-content" className="max-w-6xl mx-auto px-4 py-8">
        <div className="mb-6">
          <h1 className="text-2xl sm:text-3xl font-bold">{data?.project?.name || 'Shared Project'}</h1>
          {data?.project?.description && <p className="text-gray-400 text-sm mt-1">{data.project.description}</p>}
          <p className="text-sm text-gray-400 mt-2">{grants.length} grant{grants.length === 1 ? '' : 's'} tracked · view only</p>
        </div>

        <div className="bg-[#161b22] border border-[#30363d] rounded-lg overflow-hidden">
          <ScrollRegion label="Tracked grants">
          <table className="w-full text-sm">
            <thead className="bg-[#0d1117]">
              <tr className="text-gray-400 text-xs">
                <th className="text-left p-3">Funder / Grant</th>
                <th className="text-left p-3">Status</th>
                <th className="text-right p-3">Awarded</th>
                <th className="text-left p-3">Deadline</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#30363d]">
              {grants.map(grant => (
                <tr key={grant.id}>
                  <td className="p-3">
                    <p className="font-medium text-white">{grant.funder_name}</p>
                    {grant.grant_title && <p className="text-xs text-gray-400">{grant.grant_title}</p>}
                  </td>
                  <td className="p-3">
                    <StatusPill name={grant.pipeline_statuses?.name || 'Unknown'} color={grant.pipeline_statuses?.color} />
                  </td>
                  <td className="p-3 text-right text-white">
                    {grant.awarded_amount ? `$${grant.awarded_amount.toLocaleString()}` : '—'}
                  </td>
                  <td className="p-3 text-gray-400">
                    {grant.deadline ? showDay(grant.deadline) : '—'}
                  </td>
                </tr>
              ))}
              {grants.length === 0 && (
                <tr><td colSpan={4} className="p-6 text-center text-gray-400">No grants to display</td></tr>
              )}
            </tbody>
          </table>
          </ScrollRegion>
        </div>

      </main>
    </div>
    </>
  );
}
