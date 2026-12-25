import { useEffect, useRef, useState } from 'react';
import { Loader } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { deleteProject, isProjectName, projectContents, type ProjectContents } from '../lib/deleteProject';

const counted = (count: number | null | undefined, one: string, many: string) =>
  count == null ? `Its ${many}` : `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** Says what goes with a project, and deletes it once its name is typed. */
export default function DeleteProjectDialog({ project, onClose, onDeleted }: {
  project: { id: string; name: string }; onClose: () => void; onDeleted: () => void;
}) {
  const [contents, setContents] = useState<ProjectContents | null>(null);
  const [typed, setTyped] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    projectContents(supabase, project.id).then(setContents).catch(err => console.warn('Could not count the project:', err));
  }, [project.id]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !deleting) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, deleting]);

  const confirmed = isProjectName(typed, project.name);

  const remove = async () => {
    if (!confirmed || deleting) return;
    setDeleting(true);
    setError('');
    try {
      await deleteProject(supabase, project.id);
      onDeleted();
    } catch (err) {
      console.error('Error deleting project:', err);
      setError("The project wasn't deleted. Please try again.");
      setDeleting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => { if (!deleting) onClose(); }}>
      <form role="dialog" aria-modal="true" aria-labelledby="delete-project-title" aria-describedby="delete-project-what"
        onClick={e => e.stopPropagation()} onSubmit={e => { e.preventDefault(); remove(); }}
        className="bg-[#161b22] border border-[#30363d] rounded-lg p-6 w-[480px] max-w-[90vw] max-h-[85vh] overflow-y-auto">
        <h3 id="delete-project-title" className="text-lg font-semibold mb-3 break-words">Delete {project.name}?</h3>
        <div id="delete-project-what" className="text-sm text-gray-300 mb-4">
          <p>This can't be undone. It deletes, for you and anyone you share the project with:</p>
          <ul className="list-disc pl-5 my-2 space-y-1">
            <li>{counted(contents?.grants, 'tracked grant', 'tracked grants')}, with status history, AI drafts and post-award requirements</li>
            <li>{counted(contents?.tasks, 'task', 'tasks')}</li>
            <li>Its matches and saved funders</li>
            <li>Its share links and calendar feeds, which stop working</li>
          </ul>
          <p>Documents in your knowledge base stay.</p>
        </div>
        <label htmlFor="delete-project-name" className="block text-sm text-gray-300 mb-1 break-words">
          Type <span className="font-semibold text-white">{project.name}</span> to confirm
        </label>
        <input ref={input} id="delete-project-name" type="text" autoComplete="off" value={typed} readOnly={deleting}
          onChange={e => setTyped(e.target.value)}
          className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
        {error && <p role="alert" className="text-sm text-red-300 mt-3">{error}</p>}
        <div className="flex justify-end gap-3 mt-5">
          <button type="button" onClick={onClose} disabled={deleting}
            className="px-4 py-2 border border-[#30363d] hover:border-[#484f58] disabled:opacity-50 rounded-lg text-sm text-gray-300">Keep project</button>
          <button type="submit" disabled={!confirmed || deleting}
            className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium">
            {deleting && <Loader size={14} className="animate-spin" />}{deleting ? 'Deleting...' : 'Delete project'}
          </button>
        </div>
      </form>
    </div>
  );
}
