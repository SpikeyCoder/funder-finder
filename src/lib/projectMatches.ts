import type { SupabaseClient } from '@supabase/supabase-js';

/** The parts of a match-funders result that a project keeps. */
export interface FunderResult {
  id?: string | null;
  foundation_ein?: string | null;
  name?: string | null;
  fit_score?: number | null;
  fit_explanation?: string | null;
  peer_match_count?: number | null;
}

const MAX_MATCHES = 50;

/** The EIN a result is saved under. */
const savedEin = (r: FunderResult) => r.foundation_ein || r.id || '';

/**
 * The results a project keeps, best first. The funders table lists some
 * foundations twice, under an EIN with and without its leading zero, and
 * project_matches takes each EIN once per project: keep the first.
 */
export function keptResults<T extends FunderResult>(results: T[]): T[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    const ein = savedEin(r);
    const key = /^\d+$/.test(ein) ? ein.padStart(9, '0') : ein;
    if (!ein || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_MATCHES);
}

/** The rows to save for a project. */
export function matchRows(projectId: string, results: FunderResult[], computedAt: string) {
  return keptResults(results).map((r) => ({
    project_id: projectId,
    funder_ein: savedEin(r),
    funder_name: r.name || savedEin(r),
    match_score: Math.round((r.fit_score || 0) * 100),
    match_reasons: r.fit_explanation || null,
    gives_to_peers: (r.peer_match_count || 0) > 0,
    computed_at: computedAt,
  }));
}

/**
 * Replaces a project's saved matches with these results. The old ones go only
 * once the new ones are in, so a failed save loses nothing. No results leave
 * the old ones as they are. Throws a message for the user when it fails.
 */
export async function saveMatches(supabase: SupabaseClient, projectId: string, results: FunderResult[]): Promise<void> {
  const rows = matchRows(projectId, results, new Date().toISOString());
  if (rows.length === 0) return;
  const { error: saveError } = await supabase
    .from('project_matches').upsert(rows, { onConflict: 'project_id,funder_ein' });
  if (saveError) {
    console.error('Error saving matches:', saveError);
    throw new Error('Your new matches could not be saved. Please try again.');
  }
  const { error: cleanupError } = await supabase
    .from('project_matches').delete().eq('project_id', projectId)
    .not('funder_ein', 'in', `(${rows.map((r) => JSON.stringify(r.funder_ein)).join(',')})`);
  if (cleanupError) {
    console.error('Error removing old matches:', cleanupError);
    throw new Error('Your new matches are saved, but some old ones could not be removed. Please try again.');
  }
}
