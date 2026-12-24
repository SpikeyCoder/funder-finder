import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader, X } from 'lucide-react';
import { getEdgeFunctionHeaders } from '../lib/supabase';
import { SUPABASE_URL } from '../lib/supabaseProject';

const SHARE_LINK_URL = `${SUPABASE_URL}/functions/v1/share-link`;

interface ShareLink {
  id: string;
  token: string;
  view_count: number;
  created_at: string;
  expires_at: string | null;
}

const linkUrl = (link: ShareLink) => `https://fundermatch.org/shared/${link.token}`;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

async function call(query: string, init: RequestInit = {}) {
  const headers = await getEdgeFunctionHeaders();
  const res = await fetch(`${SHARE_LINK_URL}${query}`, { ...init, headers: { 'Content-Type': 'application/json', ...headers } });
  if (!res.ok) throw new Error(`share-link ${res.status}`);
  return res.json();
}

/** A project's share links: the ones that still open, with a way to add one and turn each off. */
export default function ShareLinksDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [error, setError] = useState('');
  // What is being created ('new') or turned off, by id: more than one can be at once
  const [busy, setBusy] = useState<string[]>([]);
  const start = (id: string) => setBusy(prev => [...prev, id]);
  const finish = (id: string) => setBusy(prev => prev.filter(b => b !== id));
  const [copied, setCopied] = useState<string | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      setLinks(await call(`?project_id=${encodeURIComponent(projectId)}`));
    } catch (err) {
      console.error('Error loading share links:', err);
      setError("Your share links didn't load.");
    }
  }, [projectId]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const create = async () => {
    start('new');
    setError('');
    try {
      const link: ShareLink = await call('', { method: 'POST', body: JSON.stringify({ project_id: projectId, scope: 'tracker' }) });
      setLinks(prev => [link, ...(prev ?? [])]);
    } catch (err) {
      console.error('Error creating share link:', err);
      setError("The link wasn't created. Please try again.");
    } finally {
      finish('new');
    }
  };

  const turnOff = async (link: ShareLink) => {
    start(link.id);
    setError('');
    try {
      await call(`?id=${link.id}`, { method: 'DELETE' });
      setLinks(prev => (prev ?? []).filter(l => l.id !== link.id));
    } catch (err) {
      console.error('Error turning off share link:', err);
      setError('The link is still on. Please try again.');
    } finally {
      finish(link.id);
    }
  };

  const copy = async (link: ShareLink) => {
    try {
      await navigator.clipboard.writeText(linkUrl(link));
      setCopied(link.id);
    } catch {
      setError("The link wasn't copied. Select it and copy it yourself.");
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="share-dialog-title" onClick={e => e.stopPropagation()}
        className="bg-[#161b22] border border-[#30363d] rounded-lg p-6 w-[480px] max-w-[90vw] max-h-[85vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3 mb-1">
          <h3 id="share-dialog-title" className="text-lg font-semibold">Share this tracker</h3>
          <button ref={closeButton} onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-white"><X size={18} /></button>
        </div>
        <p className="text-sm text-gray-400 mb-4">Anyone with a link can view the tracker, but not change it, until you turn the link off.</p>

        {error && (
          <p role="alert" className="text-sm text-red-300 mb-3">
            {error} {!links && <button onClick={load} className="underline hover:text-red-200">Try again</button>}
          </p>
        )}
        {!links && !error && <Loader size={18} className="animate-spin text-gray-400 mb-4" aria-label="Loading links" />}

        {links && links.length > 0 && (
          <ul className="divide-y divide-[#30363d] border-y border-[#30363d] mb-4">
            {links.map(link => (
              <li key={link.id} className="py-3">
                <div className="flex gap-2">
                  <input type="text" readOnly value={linkUrl(link)} aria-label={`Link created ${day(link.created_at)}`} onFocus={e => e.target.select()}
                    className="flex-1 min-w-0 bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm" />
                  <button onClick={() => copy(link)}
                    className="flex items-center gap-1.5 px-3 py-2 border border-[#30363d] hover:border-[#484f58] rounded-lg text-sm text-gray-300 shrink-0">
                    {copied === link.id ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy</>}
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2 mt-2">
                  <p className="text-xs text-gray-400">
                    Created {day(link.created_at)} · opened {link.view_count} time{link.view_count === 1 ? '' : 's'}
                    {link.expires_at && ` · expires ${day(link.expires_at)}`}
                  </p>
                  <button onClick={() => turnOff(link)} disabled={busy.includes(link.id)} className="text-sm text-red-400 hover:text-red-300 disabled:opacity-50 shrink-0">
                    {busy.includes(link.id) ? 'Turning off…' : 'Turn off'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {links && links.length === 0 && <p className="text-sm text-gray-300 mb-4">No links are on.</p>}

        {links && (
          <button onClick={create} disabled={busy.includes('new')} className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg text-sm font-medium">
            {busy.includes('new') ? 'Creating…' : 'Create a link'}
          </button>
        )}
      </div>
    </div>
  );
}
