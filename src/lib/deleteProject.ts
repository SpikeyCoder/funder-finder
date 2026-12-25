import type { SupabaseClient } from '@supabase/supabase-js';

/** How much a project holds, or null for what couldn't be counted. */
export interface ProjectContents {
  grants: number | null;
  tasks: number | null;
}

export async function projectContents(supabase: SupabaseClient, projectId: string): Promise<ProjectContents> {
  const count = async (table: string) => {
    const { count: rows, error } = await supabase
      .from(table).select('id', { count: 'exact', head: true }).eq('project_id', projectId);
    return error ? null : rows;
  };
  const [grants, tasks] = await Promise.all([count('tracked_grants'), count('tasks')]);
  return { grants, tasks };
}

const plain = (name: string) => name.normalize('NFC').replace(/\s+/g, ' ').trim();

/** Whether what was typed is the project's name, as the page shows it. */
export const isProjectName = (typed: string, name: string) => plain(typed) === plain(name);

/**
 * Deletes a project and, through the database's own rules, everything in it.
 * The database lets only its owner do this, and answers anyone else with no
 * rows rather than an error, so that counts as a failure here.
 */
export async function deleteProject(supabase: SupabaseClient, projectId: string): Promise<void> {
  const { data, error } = await supabase.from('projects').delete().eq('id', projectId).select('id');
  if (error) throw error;
  if (data.length === 0) throw new Error('No project was deleted');
}
