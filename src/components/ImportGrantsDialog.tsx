import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader, Upload, X } from 'lucide-react';
import { getEdgeFunctionHeaders } from '../lib/supabase';
import { SUPABASE_URL } from '../lib/supabaseProject';
import { GRANT_FIELDS, NOTHING_SENT, guessColumns, readCsv, sendGrants, toGrants, type ColumnChoice, type GrantRow } from '../lib/grantCsv';

const LABELS = { funder_name: 'Funder name', grant_title: 'Grant title', amount: 'Amount', deadline: 'Deadline', status: 'Status', notes: 'Notes', url: 'URL' };
const count = (n: number, one: string, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const downloadTemplate = () => {
  const template = 'Funder Name,Grant Title,Amount,Deadline (YYYY-MM-DD),Status,Notes,URL\nExample Foundation,Community Grant 2026,50000,2026-06-15,Researching,"Follow up in April",https://example.org/apply';
  const url = URL.createObjectURL(new Blob([template], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'fundermatch_import_template.csv';
  a.click();
  URL.revokeObjectURL(url);
};

/** Imports a CSV file's rows into a project's tracker. */
export default function ImportGrantsDialog({ projectId, onClose, onImported }: {
  projectId: string; onClose: () => void; onImported: () => void;
}) {
  const [file, setFile] = useState<ReturnType<typeof readCsv> | null>(null);
  const [choice, setChoice] = useState<ColumnChoice>({});
  const [state, setState] = useState<'choosing' | 'importing' | 'stopped' | 'done'>('choosing');
  const [progress, setProgress] = useState(NOTHING_SENT);
  const [retried, setRetried] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const importing = state === 'importing';
  const { grants, noFunder, unread } = useMemo(() => toGrants(file?.rows ?? [], choice), [file, choice]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !importing) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, importing]);

  // Leaving the page would stop the import partway
  useEffect(() => {
    if (!importing) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [importing]);

  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setError('');
    try {
      if (!/\.csv$/i.test(chosen.name)) throw new Error("That isn't a CSV file. In Excel or Google Sheets, save or download it as CSV first.");
      const read = readCsv(await chosen.text());
      setFile(read);
      setChoice(guessColumns(read.headers));
    } catch (err) {
      setError(err instanceof Error ? err.message : "That file couldn't be read.");
    }
  };

  const send = async (rows: GrantRow[]) => {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/tracked-grants`, {
      method: 'POST',
      headers: await getEdgeFunctionHeaders(),
      body: JSON.stringify({ import: true, project_id: projectId, rows }),
    });
    if (!res.ok) throw new Error(`Import failed: ${res.status}`);
    return res.json();
  };

  const start = async () => {
    if (running.current) return;
    running.current = true;
    setState('importing');
    try {
      await sendGrants(grants, progress, send, setProgress);
      setState('done');
    } catch (err) {
      console.error('CSV import error:', err);
      setState('stopped');
    } finally {
      running.current = false;
      onImported();
    }
  };

  const blanks = [
    unread.amount && count(unread.amount, 'amount'), unread.deadline && count(unread.deadline, 'deadline'), unread.url && count(unread.url, 'URL'),
  ].filter(Boolean).join(', ');
  const main = 'flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors';
  const plain = 'px-4 py-2 bg-[#0d1117] border border-[#30363d] text-gray-300 rounded-lg text-sm';

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => { if (!importing) onClose(); }}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="csv-import-modal-title" onClick={e => e.stopPropagation()}
        className="bg-[#161b22] border border-[#30363d] rounded-xl w-full max-w-2xl p-6 max-h-[80vh] overflow-y-auto focus:outline-hidden">
        <div className="flex items-center justify-between mb-4">
          <h2 id="csv-import-modal-title" className="text-lg font-semibold text-white">Import Grants from CSV</h2>
          <button onClick={onClose} disabled={importing} aria-label="Close dialog" className="p-1 text-gray-400 hover:text-white disabled:opacity-50"><X size={20} /></button>
        </div>

        {state === 'choosing' && !file && (
          <div className="space-y-4">
            <button onClick={downloadTemplate} className="text-sm text-blue-400 hover:text-blue-300 underline">Download CSV Template</button>
            <div onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); choose(e.dataTransfer.files[0]); }}
              className="border-2 border-dashed border-[#30363d] rounded-lg p-8 text-center">
              <Upload size={32} className="mx-auto text-gray-400 mb-3" />
              <p className="text-gray-400 mb-3">Drop a CSV here, or</p>
              <input ref={fileInput} type="file" accept=".csv" aria-label="CSV file" className="hidden"
                onChange={e => { choose(e.target.files?.[0]); e.target.value = ''; }} />
              <button onClick={() => fileInput.current?.click()} className={`${main} mx-auto`}>Choose File</button>
            </div>
            {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
          </div>
        )}

        {state === 'choosing' && file && (
          <div className="space-y-4">
            <p className="text-sm text-gray-400">{count(file.rows.length, 'row')} found. Check which column fills each field.</p>
            <div className="grid grid-cols-2 gap-3">
              {GRANT_FIELDS.map(field => (
                <div key={field}>
                  <label htmlFor={`csv-${field}`} className="block text-xs text-gray-400 mb-1">{LABELS[field]}</label>
                  <select id={`csv-${field}`} value={choice[field] || ''} onChange={e => setChoice(c => ({ ...c, [field]: e.target.value }))}
                    className="w-full bg-[#0d1117] border border-[#30363d] rounded-sm px-2 py-1.5 text-white text-sm">
                    <option value="">— Skip —</option>
                    {file.headers.map(col => <option key={col} value={col}>{col}</option>)}
                  </select>
                </div>
              ))}
            </div>
            <div tabIndex={0} role="region" aria-label="First rows of your CSV" className="relative overflow-auto border border-[#30363d] rounded-lg max-h-48">
              <table className="w-full text-xs">
                <thead className="bg-[#0d1117]">
                  <tr>{file.headers.map(col => <th key={col} className="px-3 py-2 text-left text-gray-400 font-medium">{col}</th>)}</tr>
                </thead>
                <tbody className="divide-y divide-[#30363d]">
                  {file.rows.slice(0, 5).map((row, i) => (
                    <tr key={i}>{file.headers.map(col => <td key={col} className="px-3 py-1.5 text-gray-300 truncate max-w-[150px]">{row[col]}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="text-sm text-amber-300 space-y-1 empty:hidden">
              {file.shifted > 0 && <li>{count(file.shifted, 'row has', 'rows have')} more cells than there are columns, so some may be in the wrong column.</li>}
              {choice.funder_name && noFunder > 0 && <li>{count(noFunder, 'row has', 'rows have')} no funder name and will be left out.</li>}
              {blanks && <li>Can't be read and will be left blank: {blanks}.</li>}
            </ul>
            <div className="flex justify-end gap-3">
              <button onClick={() => setFile(null)} className={plain}>Back</button>
              <button onClick={start} disabled={!grants.length} className={main}>Import {count(grants.length, 'grant')}</button>
            </div>
          </div>
        )}

        {importing && (
          <div className="space-y-3">
            <p role="status" className="flex items-center gap-2 text-sm text-gray-300">
              <Loader size={16} className="animate-spin" /> Importing: {progress.sent.toLocaleString('en-US')} of {count(grants.length, 'grant')}
            </p>
            <progress aria-label="Import progress" value={progress.sent} max={grants.length} className="w-full" />
            <p className="text-sm text-gray-400">Keep this page open until it's done.</p>
          </div>
        )}

        {state === 'stopped' && (
          <div className="space-y-4">
            <p role="alert" className="text-sm text-red-300">
              The import stopped after {progress.sent.toLocaleString('en-US')} of {count(grants.length, 'grant')}. Trying again goes on from there and won't add anything twice.
            </p>
            <div className="flex justify-end gap-3">
              <button onClick={onClose} className={plain}>Close</button>
              <button onClick={() => { setRetried(true); start(); }} className={main}>Try again</button>
            </div>
          </div>
        )}

        {state === 'done' && (
          <div className="space-y-4">
            <div role="status" className="text-sm text-gray-300 space-y-1">
              <p>{count(progress.imported, 'grant')} added.</p>
              {progress.skipped > 0 && <p>{count(progress.skipped, 'row was', 'rows were')} already in this project{retried ? ' (some may have been added just before the import stopped)' : ''} or repeated in the file, so {progress.skipped === 1 ? 'it was' : 'they were'} skipped.</p>}
              {progress.failed > 0 && <p className="text-red-300">{count(progress.failed, 'row')} couldn't be added.</p>}
            </div>
            <div className="flex justify-end"><button onClick={onClose} className={main}>Done</button></div>
          </div>
        )}
      </div>
    </div>
  );
}
