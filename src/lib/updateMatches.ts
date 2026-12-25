import type { SupabaseClient } from '@supabase/supabase-js';
import { projectMission } from './nteeCategories';
import { saveMatches, type FunderResult } from './projectMatches';
import { SUPABASE_URL } from './supabaseProject';

const MATCH_FUNDERS_URL = `${SUPABASE_URL}/functions/v1/match-funders`;

/** The parts of a saved project that its funder search uses. */
export interface SearchableProject {
  id: string;
  name: string;
  description?: string | null;
  location_scope?: { state: string }[] | null;
  fields_of_work?: string[] | null;
  keywords?: string[] | null;
  budget_min?: number | null;
  budget_max?: number | null;
}

interface Update {
  body: string;
  done: Promise<FunderResult[]>;
  outcome: 'running' | 'saved' | 'found none' | 'failed';
}

// Each project's latest update since the site was opened. Kept here because
// a page and its state are gone when the user changes tab, but its search is not.
const latest = new Map<string, Update>();

/** How this project's latest update went, if it has had one since the site was opened. */
export const lastUpdate = (projectId: string) => latest.get(projectId)?.outcome;

/**
 * Whether opening a project's matches should search for them: its owner has
 * none saved, and that hasn't already failed or found nothing. Each search
 * costs money, so those wait for the owner to ask.
 */
export function searchesOnOpening(projectId: string, isOwner: boolean, noSavedMatches: boolean): boolean {
  const last = lastUpdate(projectId);
  return isOwner && noSavedMatches && last !== 'failed' && last !== 'found none';
}

async function search(body: string, headers: Record<string, string>): Promise<FunderResult[]> {
  const res = await fetch(MATCH_FUNDERS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Match computation failed (${res.status})`);
  if (!Array.isArray(data?.results)) throw new Error('The funder search gave an incomplete answer. Please try again.');
  return data.results;
}

/**
 * Searches for a project's funders and saves them as its matches. Asked again
 * for the same search while one is going, it waits for that one; asked for
 * another, the newer one's results are the ones saved. Throws a message for
 * the user when it fails.
 */
export function updateMatches(
  supabase: SupabaseClient, project: SearchableProject, headers: Record<string, string>,
): Promise<FunderResult[]> {
  const body = JSON.stringify({
    mission: projectMission({
      name: project.name, description: project.description,
      fields: project.fields_of_work, keywords: project.keywords,
    }),
    locationServed: project.location_scope?.map((l) => l.state).join(', ') || undefined,
    budgetBand: project.budget_min ? `${project.budget_min}-${project.budget_max || ''}` : undefined,
  });
  const before = latest.get(project.id);
  if (before?.outcome === 'running' && before.body === body) return before.done;

  const newer = () => {
    const now = latest.get(project.id);
    return now === update ? undefined : now;
  };
  const run = async () => {
    try {
      const results = await search(body, headers);
      const replacement = newer();
      if (replacement) return await replacement.done;
      await saveMatches(supabase, project.id, results);
      update.outcome = results.length > 0 ? 'saved' : 'found none';
      return results;
    } catch (err) {
      update.outcome = 'failed';
      throw err;
    }
  };
  const update: Update = { body, outcome: 'running', done: Promise.resolve([]) };
  latest.set(project.id, update);
  update.done = run();
  return update.done;
}
