import type { SupabaseClient } from '@supabase/supabase-js';
import type { SearchableProject } from './updateMatches';

/** What onboarding's First Project step asks for. */
export interface FirstProjectForm {
  name: string;
  description: string;
  funding: string;
  focusArea: string;
}

/** The project the user already created in onboarding, or null if there is none. */
export async function findFirstProject(supabase: SupabaseClient, userId: string): Promise<SearchableProject | null> {
  const { data, error } = await supabase
    .from('onboarding_progress').select('projects(*)').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return (data?.projects as unknown as SearchableProject | null | undefined) ?? null;
}

/** The form filled in with a saved project. */
export function formFor(project: SearchableProject): FirstProjectForm {
  return {
    name: project.name,
    description: project.description || '',
    funding: project.budget_min ? `$${project.budget_min.toLocaleString('en-US')}` : '',
    focusArea: project.fields_of_work?.[0] || '',
  };
}

function columnsFor(form: FirstProjectForm) {
  const budget = parseInt(form.funding.replace(/[^0-9]/g, ''), 10) || null;
  return {
    name: form.name.trim(),
    description: form.description.trim() || null,
    fields_of_work: form.focusArea ? [form.focusArea] : null,
    budget_min: budget,
    budget_max: budget,
  };
}

/**
 * Saves the step: creates the project, or updates the one already created.
 * An update sends only what the user changed in the form, which shows less
 * than the project may hold by now. Returns the saved project itself, not a
 * copy, when nothing changed.
 */
export async function saveFirstProject(
  supabase: SupabaseClient, userId: string, form: FirstProjectForm, saved: SearchableProject | null,
): Promise<SearchableProject> {
  const columns = columnsFor(form);
  if (!saved) {
    const { data, error } = await supabase
      .from('projects').insert({ user_id: userId, ...columns, is_default: true }).select().single();
    if (error) throw error;
    return data;
  }
  const before: Record<string, unknown> = columnsFor(formFor(saved));
  const changed = Object.fromEntries(
    Object.entries(columns).filter(([column, value]) => JSON.stringify(value) !== JSON.stringify(before[column])),
  );
  if (Object.keys(changed).length === 0) return saved;
  const { data, error } = await supabase
    .from('projects').update(changed).eq('id', saved.id).select().maybeSingle();
  if (error) throw error;
  // Deleted since, in another tab
  return data ?? saveFirstProject(supabase, userId, form, null);
}
