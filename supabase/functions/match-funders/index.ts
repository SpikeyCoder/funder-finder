/**
 * match-funders - Supabase Edge Function
 *
 * Receives { mission, locationServed, keywords, budgetBand, forceRefresh, peerNonprofits }.
 * Returns ranked funders with prior-grantee fit metadata:
 *   - fit_score (0..1)
 *   - fit_explanation
 *   - limited_grant_history_data
 *   - similar_past_grantees (top 3)
 *
 * Scoring strategy:
 *   1) Baseline mission/location alignment against funder metadata
 *   2) Prior-grantee similarity (mission + location + budget), last 5 years
 *   3) Budget mismatch downweight for foundations whose grantee history skews larger
 *   4) Fallback to baseline when grant-history data is missing/incomplete
 */

import { isGranteeLabel } from '../_shared/grantee_label.ts';
import { ipRateLimit } from '../_shared/rate_limit.ts';
import { safeFetch } from '../_shared/safe_fetch.ts';
import {
  DISCOVERY_ERROR_RECHECK_MS, DISCOVERY_MISS_RECHECK_MS, type DiscoveryResult, discoverGrantUrlsInBatch,
} from './discovery.ts';
import { granteeNameQuery, hasWordsInOrder, joinPossessives } from './peer_names.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY') || '';

// Overall wall-clock budget for a single /match-funders request. Protects
// against the combined latency of suggestPeers + peer-name ilikes + fallback
// full-text search exceeding the Supabase edge function limit (~150s) — which
// the browser reports as an opaque "Failed to fetch".
const REQUEST_BUDGET_MS = 60_000;

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const FOUNDATION_SCAN_LIMIT = 250;
const CANDIDATE_LIMIT = 120;
const MIN_RESULT_FIT_SCORE = 0.1;
const MIN_GRANT_YEAR = new Date().getUTCFullYear() - 5;
const SCORING_VERSION = 'grantee-fit-v8';
const PROPUBLICA_API_BASE = 'https://projects.propublica.org/nonprofits/api/v2';
const PROPUBLICA_ORG_BASE = 'https://projects.propublica.org/nonprofits/organizations';
const PROPUBLICA_FULL_TEXT_SEARCH = 'https://projects.propublica.org/nonprofits/full_text_search';
const PROPUBLICA_FULL_TEXT_BASE = 'https://projects.propublica.org/nonprofits/full_text';
const PEER_LIVE_QUERY_MIN_RESULTS = 3;
const PEER_LIVE_QUERY_MAX_FOUNDATIONS = 12;
const PEER_LIVE_QUERY_MAX_FILINGS_PER_FOUNDATION = 1;
const PEER_LIVE_QUERY_TIMEOUT_MS = 25000;
const PEER_FULL_TEXT_MAX_QUERY_TERMS = 8;
const PEER_FULL_TEXT_MAX_CANDIDATES = 80;
const PEER_FULL_TEXT_MAX_FETCHES = 20;
const PEER_FULL_TEXT_MAX_PAGES_PER_QUERY = 2;
// Many more could need more memory than a function has. Above it, only a funder's first grant in each search is kept.
const PEER_DB_MAX_GRANTS = 40000;
const PEER_DB_EIN_BATCH_SIZE = 20;
const PEER_DB_EIN_QUERY_LIMIT = 12000;
const PEER_DB_NAME_QUERY_LIMIT = 15000;
// "Habitat for Humanity" (5,300) takes up to 6 s to look for in every state, "Children's Hospital" (8,400) 10 s.
const PEER_DB_SHARED_NAME_GRANT_LIMIT = 8000;
const PEER_DB_SHARED_NAME_ORG_LIMIT = 200;
// Of all such names together.
const PEER_DB_SHARED_NAMES_ORG_LIMIT = 600;
const PEER_DB_SHARED_NAME_SEARCHES_AT_ONCE = 4;
// What another such search and looking up the funders after it can take.
const PEER_DB_EVERY_STATE_TIME_MS = 30_000;
// The URL is 6 KB then; it can have 8.
const PEER_FUNDERS_PER_REQUEST = 300;
// Funders returned at most, the best first. A search of a few large nonprofits matches many
// more, and reading and sending them all takes much of the computing time there is.
const PEER_MAX_RESULTS = 5_000;
const PEER_DB_TIMEOUT_FALLBACK_FOUNDER_LIMIT = 220;
const PEER_DB_TIMEOUT_FALLBACK_BATCH_SIZE = 60;
const PEER_DB_TIMEOUT_FALLBACK_QUERY_LIMIT = 1000;

// Tuned on eval/cases.silver.jsonl via scripts/tune-ranker-weights.js.
const SCORING_WEIGHTS = {
  topGrantAverageN: 6,
  recencySlope: 0.0429,
  recencyFloor: 0.5096,
  baselineMission: 0.5564,
  baselineLocation: 0.4436,
  grantMission: 0.4967,
  grantLocation: 0.1222,
  grantSize: 0.3811,
  historyWeightMin: 0.534,
  historyCoverageBoost: 0.1599,
  historyWeightMax: 0.6744,
  historyWeightMaxLimited: 0.5871,
  sizePenaltyMultiplier: 0.1721,
  medianBandPenalty: 0.0464,
  noBudgetFitPenalty: 0.24,
  lowBudgetFitPenalty: 0.08,
  excludeBaselinePenalty: 0.24,
  excludeGrantPenalty: 0.28,
  excludeHistoryPenalty: 0.14,
  dataCompletenessBonus: 0.0263,
  fallbackBaselineMultiplier: 0.9489,
  limitedDataMinGrants: 3,
  limitedDataMinCompleteness: 0.1882,
} as const;

// FM-2026-06-12-02: CORS allowlist now sourced from `_shared/cors.ts`. The
// previous inline ALLOWED_ORIGINS + corsHeaders pair was functionally
// equivalent but drifted away from the canonical list. Same migration
// pattern as the now-closed FM-2026-06-12-01. See
// compliance/cors-consolidation-2026-06-12.md.
import { corsHeaders as _sharedCorsHeaders } from '../_shared/cors.ts';

/**
 * Enrich similar_past_grantees with ein from recipient_organizations
 * when grantee_ein is missing from foundation_grants.
 */
async function enrichGranteeEins(results: any[]): Promise<void> {
  const missingNames = new Set<string>();
  for (const funder of results) {
    for (const g of funder.similar_past_grantees || []) {
      if (!g.ein && g.name) missingNames.add(g.name.toUpperCase());
    }
  }
  if (missingNames.size === 0) return;

  const nameList = [...missingNames].slice(0, 150);
  const nameFilter = nameList.map((n) => `"${n.replace(/"/g, '\\"')}"`).join(',');
  // Only organizations with grants on record (or added other than from the
  // IRS file): an IRS-file row of the same name, never granted to, is often a
  // different organization elsewhere.
  const url = `${SUPABASE_URL}/rest/v1/recipient_organizations?select=ein,name&name=in.(${encodeURIComponent(nameFilter)})&or=(source.is.null,grant_count.gt.0)&limit=300`;
  try {
    const resp = await fetch(url, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    });
    if (!resp.ok) return;
    const rows: { ein: string; name: string }[] = await resp.json();
    const einMap = new Map<string, string>();
    for (const row of rows) {
      const key = row.name.toUpperCase();
      if (!einMap.has(key) && row.ein) einMap.set(key, row.ein);
    }
    for (const funder of results) {
      for (const g of funder.similar_past_grantees || []) {
        if (!g.ein && g.name) {
          const found = einMap.get(g.name.toUpperCase());
          if (found) g.ein = found;
        }
      }
    }
  } catch (_e) { /* non-critical — skip silently */ }
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'their', 'they', 'them', 'our',
  'are', 'was', 'were', 'have', 'has', 'had', 'into', 'about', 'through', 'within', 'without',
  'over', 'under', 'into', 'onto', 'who', 'whom', 'where', 'when', 'which', 'while', 'there',
  'across', 'program', 'programs', 'organization', 'organizations', 'nonprofit', 'nonprofits',
]);

// Words that names have or leave out: "and" is often "&", which is no word.
const PEER_NAME_SUFFIX_WORDS = new Set([
  'the', 'and', 'inc', 'incorporated', 'llc', 'ltd', 'nfp', 'co', 'corp', 'corporation', 'company',
  'foundation', 'fund', 'trust', 'association', 'society', 'group', 'services',
  'service', 'organization', 'org',
]);

type BudgetBand = 'under_250k' | '250k_1m' | '1m_5m' | 'over_5m' | 'prefer_not_to_say';

interface FunderRow {
  id: string;
  name: string;
  type: string;
  foundation_ein: string | null;
  description: string | null;
  focus_areas: string[] | null;
  ntee_code: string | null;
  city: string | null;
  state: string | null;
  website: string | null;
  contact_url: string | null;
  programs_url: string | null;
  apply_url: string | null;
  discovered_apply_url: string | null;
  news_url: string | null;
  total_giving: number | null;
  asset_amount: number | null;
  grant_range_min: number | null;
  grant_range_max: number | null;
  contact_name: string | null;
  contact_title: string | null;
  contact_email: string | null;
  next_step: string | null;
}

interface GrantRow {
  id: string;
  foundation_id: string;
  grant_year: number;
  grant_amount: number | null;
  grantee_name: string;
  grantee_ein: string | null;
  grantee_city: string | null;
  grantee_state: string | null;
  grantee_country: string | null;
  purpose_text: string | null;
  ntee_code: string | null;
  mission_signal_text: string | null;
  grantee_budget_band: number | null;
  mission_embedding?: unknown;
  /** Of a grant found by a peer search, which leaves out the texts: whether its mission or category is known. */
  described?: boolean;
  /** Of a grant found by a peer search. */
  grantee?: Grantee;
}

/** The grantee of many grants, with what is worked out from it once: a request has little computing time. */
interface Grantee {
  name: string;
  ein: string | null;
  peers?: string[];
  key?: string;
}

/** What peer_grants_short gives. A grant has its grantee's place in `grantees`, and its purpose and category only if asked for. */
interface ShortGrants {
  grantees: [name: string, ein: string | null][];
  grants: [
    id: string, foundationId: string, year: number, amount: number | null, grantee: number, described: 0 | 1,
    purpose?: string | null, ntee?: string | null,
  ][];
}

interface HistoryFeatureRow {
  foundation_id: string;
  grants_last_5y_count: number;
  data_completeness_score: number;
  median_grantee_budget_band: number | null;
}

interface FilingRow {
  foundation_id: string;
}

interface UserLocation {
  city: string | null;
  state: string | null;
  region: string | null;
  isNationalUS: boolean;
  isGlobal: boolean;
  hasLocationInput: boolean;
}

interface ScoredGrant {
  grant: GrantRow;
  score: number;
  missionScore: number;
  locationScore: number;
  sizeScore: number;
  exclusionOverlap: number;
}

interface PeerProfile {
  input: string;
  canonicalName: string;
  normalizedName: string;
  tokenSignature: string[];
  /** Several for a name that many local organizations share. */
  eins: string[];
  city: string | null;
  state: string | null;
  /** Whether grants to its name are then looked for in every state too. */
  everywhere: boolean;
}

interface PeerFullTextCandidate {
  foundationEin: string;
  objectId: string;
  formName: 'IRS990ScheduleI' | 'IRS990PF';
}

interface ParsedScheduleIGrant {
  grantee_name: string;
  grantee_ein: string | null;
  grantee_city: string | null;
  grantee_state: string | null;
  grantee_country: string | null;
  grant_amount: number | null;
  purpose_text: string | null;
}

interface ParsedScheduleIPage {
  taxYear: number | null;
  filerName: string | null;
  filerCity: string | null;
  filerState: string | null;
  grants: ParsedScheduleIGrant[];
}

interface PeerFullTextMatchSet {
  foundationEin: string;
  foundationName: string | null;
  foundationCity: string | null;
  foundationState: string | null;
  foundationCode: number | null;
  subsectionCode: number | null;
  grants: GrantRow[];
}

function corsHeaders(requestOrigin: string | null): Record<string, string> {
  // Delegated to `_shared/cors.ts` (FM-2026-06-12-02).
  return _sharedCorsHeaders(requestOrigin);
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stem(token: string): string {
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith('es')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function tokenize(text: string): Set<string> {
  const cleaned = normalizeText(text);
  if (!cleaned) return new Set();
  const parts = cleaned
    .split(' ')
    .map((t) => stem(t.trim()))
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return new Set(parts);
}

function lexicalSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) overlap += 1;
  }
  return overlap / Math.sqrt(a.size * b.size);
}

// ── Concept synonym expansion for exclusion filtering ──────────────────
// Maps root concepts to related terms that should also trigger exclusion.
// When a user excludes "food insecurity", we should also catch orgs whose
// names/missions mention "feeding", "hunger", "nutrition", "meal", etc.
const CONCEPT_SYNONYMS: Record<string, string[]> = {
  food: ['feed', 'hunger', 'hungry', 'nutrition', 'meal', 'pantry', 'grocery', 'nourish', 'cuisine', 'culinary', 'diet', 'eat', 'kitchen', 'soup'],
  housing: ['shelter', 'homeless', 'hous', 'rent', 'evict', 'tenant', 'landlord', 'dwelling', 'domicil', 'unhoused', 'unshelter'],
  health: ['medical', 'clinic', 'hospital', 'wellness', 'healthcare', 'disease', 'illness', 'patient', 'treatment', 'therapy', 'diagnos'],
  education: ['school', 'teach', 'learn', 'academic', 'student', 'literacy', 'tutor', 'scholar', 'classroom', 'curriculum'],
  environment: ['climate', 'conservation', 'ecological', 'wildlife', 'nature', 'green', 'sustain', 'pollut', 'emission', 'renewable'],
  animal: ['wildlife', 'pet', 'veterinar', 'shelter', 'humane', 'spay', 'neuter', 'rescue', 'canine', 'feline', 'equine'],
  art: ['music', 'theater', 'theatre', 'dance', 'perform', 'gallery', 'museum', 'creative', 'cultural', 'orchestra', 'symphony', 'opera'],
  religion: ['church', 'faith', 'worship', 'ministry', 'congregation', 'parish', 'mosque', 'synagogue', 'temple', 'spiritual'],
  veteran: ['military', 'armed force', 'servicemember', 'combat', 'deployment'],
  disability: ['handicap', 'accessible', 'impair', 'blind', 'deaf', 'wheelchair', 'adaptive'],
  addiction: ['substance', 'recovery', 'sober', 'rehab', 'detox', 'alcohol', 'drug', 'opioid'],
  immigrant: ['refugee', 'migrant', 'asylum', 'resettl', 'newcomer', 'undocument'],
};

// NTEE code prefixes that map to excluded concept areas
const CONCEPT_NTEE_PREFIXES: Record<string, string[]> = {
  food: ['K'],         // Food, Agriculture & Nutrition
  housing: ['L'],      // Housing & Shelter
  health: ['E', 'F', 'G', 'H'], // Health, Mental Health, Disease, Medical Research
  education: ['B'],    // Education
  environment: ['C', 'D'], // Environment, Animal-Related
  animal: ['D'],       // Animal-Related
  art: ['A'],          // Arts, Culture, Humanities
  religion: ['X'],     // Religion-Related
};

/**
 * Expands exclusion tokens with concept synonyms.
 * For each token in the exclusion set, if it matches a concept key or is a
 * synonym of a concept, adds all related synonyms to the returned set.
 * This ensures "food insecurity" also catches "Feeding America", "hunger relief", etc.
 */
function expandExclusionTokens(baseTokens: Set<string>): Set<string> {
  const expanded = new Set(baseTokens);
  for (const token of baseTokens) {
    // Check if the token matches a concept key directly
    for (const [concept, synonyms] of Object.entries(CONCEPT_SYNONYMS)) {
      const conceptStem = stem(concept);
      if (token === conceptStem || token === concept) {
        // Add all synonym stems
        for (const syn of synonyms) expanded.add(stem(syn));
        expanded.add(conceptStem);
      }
      // Check if the token matches any synonym → pull in the whole concept family
      for (const syn of synonyms) {
        if (token === stem(syn) || token === syn) {
          expanded.add(conceptStem);
          for (const s of synonyms) expanded.add(stem(s));
          break;
        }
      }
    }
  }
  return expanded;
}

/**
 * Returns NTEE prefixes that should be excluded based on exclusion tokens.
 */
function getExcludedNteePrefixes(baseTokens: Set<string>): Set<string> {
  const prefixes = new Set<string>();
  for (const token of baseTokens) {
    for (const [concept, nteePrefixes] of Object.entries(CONCEPT_NTEE_PREFIXES)) {
      const conceptStem = stem(concept);
      if (token === conceptStem || token === concept) {
        for (const p of nteePrefixes) prefixes.add(p);
      }
      // Also check synonyms
      const synonyms = CONCEPT_SYNONYMS[concept];
      if (synonyms) {
        for (const syn of synonyms) {
          if (token === stem(syn)) {
            for (const p of nteePrefixes) prefixes.add(p);
            break;
          }
        }
      }
    }
  }
  return prefixes;
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function hashKey(
  mission: string,
  locationServed: string,
  keywords: string[],
  budgetBand: BudgetBand,
): string {
  const normalized = [
    SCORING_VERSION,
    mission.trim().toLowerCase(),
    locationServed.trim().toLowerCase(),
    keywords.map((k) => k.trim().toLowerCase()).sort().join('|'),
    budgetBand,
  ].join('||');

  let h = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    h = Math.imul(31, h) + normalized.charCodeAt(i) | 0;
  }
  return h.toString(36);
}

// Default per-query timeout. PostgREST's own statement_timeout varies by plan
// (often 30-60s); without a client-side timeout, a single slow query can stall
// the entire edge function until its ~150s wall clock runs out — which the
// browser surfaces as "Failed to fetch".
const SB_FETCH_DEFAULT_TIMEOUT_MS = 12_000;
const SB_FETCH_BATCHES_AT_ONCE = 16;

interface SbFetchOptions extends RequestInit {
  timeoutMs?: number;
}

async function sbFetch(path: string, options: SbFetchOptions = {}) {
  const { timeoutMs = SB_FETCH_DEFAULT_TIMEOUT_MS, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        ...(fetchOptions.headers || {}),
      },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Supabase error [${res.status}] ${body.slice(0, 500)}`);
    }

    return res;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error(`Supabase client timeout after ${timeoutMs}ms (statement timeout)`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function toExternalUrl(url: string | null | undefined): string | null {
  let s = url?.trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/[^/]*\.github\.io\/[^/]+\/funder\//, '');
  if (!s || s.startsWith('/')) return null;
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  return `https://${s}`;
}

function normalizedEin(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  return digits.length === 9 ? digits : null;
}

// ── Real-time grant page discovery (see discovery.ts) ──────────────────────

/** A result row discovery looks for a grant page for: a website, and no apply link yet. */
function needsGrantLink(row: FunderRow): boolean {
  return !!row.website && !row.apply_url && !row.discovered_apply_url;
}

/**
 * After the response: look for grant application pages for the returned
 * funders that have a website but no apply link, best-ranked first, within
 * DISCOVERY_BUDGET_MS, and record the outcome for later searches. Funders due
 * for a recheck later (apply_url_recheck_at) are skipped; if that lookup fails
 * (e.g. before the migration), none are, except on `fromCache`. Returns how
 * many grant pages were found. Errors are logged, never thrown.
 */
async function discoverInBackground(
  results: FunderRow[],
  { fromCache = false } = {},
): Promise<number> {
  try {
    const ids = results.filter(needsGrantLink).map((row) => row.id);
    let rows: { id: string; website: string | null }[];
    try {
      // The funders still without a link and due a scan, with their website
      // as it is now (cached results may be days old)
      const now = encodeURIComponent(new Date().toISOString());
      rows = await sbFetchBatched<{ id: string; website: string | null }>(
        `funders?select=id,website&id=in.{{IN_FILTER}}&apply_url=is.null&discovered_apply_url=is.null` +
          `&or=(apply_url_recheck_at.is.null,apply_url_recheck_at.lte.${now})`,
        ids,
      );
    } catch (e) {
      // e.g. before the apply_url_recheck_at migration: nothing would be
      // recorded, so cache hits would rescan every time; only fresh searches scan
      if (fromCache) return 0;
      console.warn('apply_url_recheck_at lookup failed; scanning all:', e);
      rows = results.filter((row) => ids.includes(row.id));
    }
    // Best-ranked first, with websites as the rest of the function links them (toExternalUrl)
    const rank = new Map(ids.map((id, i) => [id, i]));
    const candidates = rows
      .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
      .map((row) => ({ id: row.id, stored: row.website, website: toExternalUrl(row.website) }))
      .filter((c): c is { id: string; stored: string; website: string } => !!c.stored && !!c.website);
    if (candidates.length === 0) return 0;
    // safeFetch: no private or metadata hosts, checked again on every redirect
    const discovery = await discoverGrantUrlsInBatch(candidates, { fetchFn: safeFetch as typeof fetch });
    await recordDiscovery(discovery, new Map(candidates.map((c) => [c.id, c.stored])));
    return discovery.found.size;
  } catch (e) {
    console.warn('grant page discovery failed:', e);
    return 0;
  }
}

type CachedRow = FunderRow & { next_step_type?: string; next_step_url?: string | null };

/**
 * Give result rows without an apply link any grant page discovery has found
 * for them (funders.discovered_apply_url), with the next step re-derived from
 * the funder's DB next_step. Returns whether any row changed. Best effort: on
 * error or timeout the rows are left as they are.
 */
async function withDiscoveredLinks(results: CachedRow[]): Promise<boolean> {
  try {
    const ids = results.filter(needsGrantLink).map((row) => row.id);
    const found = await sbFetchBatched<{ id: string; next_step: string | null; discovered_apply_url: string }>(
      'funders?select=id,next_step,discovered_apply_url&id=in.{{IN_FILTER}}&discovered_apply_url=not.is.null',
      ids,
    );
    const byId = new Map(found.map((row) => [row.id, row]));
    for (const row of results) {
      const hit = byId.get(row.id);
      if (!hit) continue;
      const funder = { ...row, next_step: hit.next_step, discovered_apply_url: hit.discovered_apply_url };
      const next = deriveNextStep(funder);
      row.discovered_apply_url = hit.discovered_apply_url;
      row.next_step = next.text;
      row.next_step_type = next.type;
      row.next_step_url = resolveNextStepUrl(next.type, funder);
    }
    return found.length > 0;
  } catch (e) {
    console.warn('discovered links for results failed:', e);
    return false;
  }
}

/**
 * After the response: discovery for cached mission results, then any grant
 * pages found (by this or any other search) written into the cache entry.
 */
async function refreshCachedResults(
  cacheKey: string,
  cachedAt: string,
  results: CachedRow[],
  { justBuilt = false } = {},
): Promise<void> {
  // Rows just built from funders already carry their links
  const linkedBefore = !justBuilt && await withDiscoveredLinks(results);
  const found = await discoverInBackground(results, { fromCache: !justBuilt });
  const linkedAfter = found > 0 && await withDiscoveredLinks(results);
  if (linkedBefore || linkedAfter) await updateSearchCache(cacheKey, cachedAt, results);
}

/** Replace the results cached for `cacheKey`, unless a newer search has replaced them. */
function updateSearchCache(cacheKey: string, cachedAt: string, results: unknown[]): Promise<unknown> {
  return sbFetch(
    `search_cache?mission_hash=eq.${encodeURIComponent(cacheKey)}&created_at=eq.${encodeURIComponent(cachedAt)}`,
    { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ results }) },
  ).catch((e) => console.warn('search cache update failed:', e));
}

/**
 * Save discovered grant page URLs, and when homepages without one are due a
 * recheck, back to the DB: each only while the funder's website (`websiteOf`,
 * as stored) is still the one scanned. Errors are logged, never thrown.
 */
async function recordDiscovery(
  { found, missed, failed }: DiscoveryResult,
  websiteOf: Map<string, string>,
): Promise<void> {
  // One PATCH per website (funders sharing one are scanned once)
  const patch = (ids: string[], body: Record<string, unknown>) =>
    [...Map.groupBy(ids, (id) => websiteOf.get(id) ?? '')].map(([website, group]) =>
      sbFetchBatched(`funders?id=in.{{IN_FILTER}}&website=eq.${encodeURIComponent(website)}`, group, 60, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(body),
      }).catch((e) => console.warn('record discovery failed:', e)));

  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  await Promise.all([
    // Hits on their own, so they're saved even without the apply_url_recheck_at column
    ...[...Map.groupBy(found.keys(), (id) => found.get(id)!)].flatMap(([url, ids]) =>
      patch(ids, { discovered_apply_url: url })),
    ...patch(missed, { apply_url_recheck_at: at(DISCOVERY_MISS_RECHECK_MS) }),
    ...patch(failed, { apply_url_recheck_at: at(DISCOVERY_ERROR_RECHECK_MS) }),
  ]);
}

/** Keep `work` running after the response is sent (Supabase Edge Runtime), where supported. */
function inBackground(work: Promise<unknown>): void {
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  runtime?.waitUntil?.(work);
}

function propublicaFoundationUrl(funder: FunderRow): string {
  const ein = normalizedEin(funder.foundation_ein);
  if (ein) {
    return `https://projects.propublica.org/nonprofits/organizations/${ein}`;
  }
  return `https://projects.propublica.org/nonprofits/search?utf8=%E2%9C%93&q=${encodeURIComponent(funder.name)}`;
}

function resolveNextStepUrl(type: string, funder: FunderRow): string | null {
  const chain: (string | null | undefined)[] = (() => {
    switch (type) {
      case 'apply':
        return [funder.apply_url, funder.discovered_apply_url, funder.programs_url, funder.website];
      case 'programs':
        return [funder.programs_url, funder.apply_url, funder.discovered_apply_url, funder.website];
      case 'contact':
        return [funder.contact_url, funder.website];
      case 'homepage':
        return [funder.website];
      case 'propublica':
        return [propublicaFoundationUrl(funder)];
      default:
        return [funder.website];
    }
  })();

  for (const url of chain) {
    const resolved = toExternalUrl(url);
    if (resolved) return resolved;
  }
  return propublicaFoundationUrl(funder);
}

function deriveNextStep(funder: FunderRow): { text: string; type: string } {
  // Priority: apply_url → discovered_apply_url → programs_url → contact → website → propublica
  // This ensures nonprofits see actionable grant pages, not IRS links.

  const nextStepText = funder.next_step?.trim();

  // If the DB has a stored next_step, check if it references IRS/guidestar — override those
  if (nextStepText) {
    const hasLegacyDirectoryFallback = /\bguidestar\b|\birs\b.*\bsearch\b|apps\.irs\.gov/i.test(nextStepText);
    if (!hasLegacyDirectoryFallback) {
      // Keep the human-written text but assign the best available type
      if (funder.apply_url) return { text: nextStepText, type: 'apply' };
      if (funder.discovered_apply_url) return { text: nextStepText, type: 'apply' };
      if (funder.programs_url) return { text: nextStepText, type: 'programs' };
      if (funder.contact_url || funder.contact_email) return { text: nextStepText, type: 'contact' };
      if (funder.website) return { text: nextStepText, type: 'homepage' };
      return { text: nextStepText, type: 'propublica' };
    }
    // Legacy IRS/guidestar text — fall through to derive a better next step
  }

  // 1. Direct grant application / LOI page (from batch enrichment)
  if (funder.apply_url) {
    return {
      type: 'apply',
      text: 'Review current grant guidelines and submit an LOI tailored to this funder\'s priorities.',
    };
  }

  // 2. Discovered grant page (from real-time homepage scan)
  if (funder.discovered_apply_url) {
    return {
      type: 'apply',
      text: 'Visit this funder\'s grant page to review application requirements and submission process.',
    };
  }

  // 3. Programs / focus areas page
  if (funder.programs_url) {
    return {
      type: 'programs',
      text: 'Review program focus areas and recent grants to identify the strongest alignment before outreach.',
    };
  }

  // 4. Contact page
  if (funder.contact_url || funder.contact_email) {
    return {
      type: 'contact',
      text: 'Share a brief mission summary and ask whether your program aligns with current funding priorities.',
    };
  }

  // 5. Bare website (homepage)
  if (funder.website) {
    return {
      type: 'homepage',
      text: 'Visit the foundation\'s website to explore funding priorities and find application details.',
    };
  }

  // 6. ProPublica fallback (last resort)
  return {
    type: 'propublica',
    text: 'Review this foundation profile on ProPublica Nonprofit Explorer to confirm recent grants and filing details.',
  };
}

const REGION_BY_STATE: Record<string, string> = {
  AL: 'south', AK: 'west', AZ: 'west', AR: 'south', CA: 'west', CO: 'west', CT: 'northeast',
  DE: 'south', DC: 'south', FL: 'south', GA: 'south', HI: 'west', ID: 'west', IL: 'midwest',
  IN: 'midwest', IA: 'midwest', KS: 'midwest', KY: 'south', LA: 'south', ME: 'northeast',
  MD: 'south', MA: 'northeast', MI: 'midwest', MN: 'midwest', MS: 'south', MO: 'midwest',
  MT: 'west', NE: 'midwest', NV: 'west', NH: 'northeast', NJ: 'northeast', NM: 'west',
  NY: 'northeast', NC: 'south', ND: 'midwest', OH: 'midwest', OK: 'south', OR: 'west',
  PA: 'northeast', RI: 'northeast', SC: 'south', SD: 'midwest', TN: 'south', TX: 'south',
  UT: 'west', VT: 'northeast', VA: 'south', WA: 'west', WV: 'south', WI: 'midwest', WY: 'west',
};

const STATE_NAME_TO_CODE: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS',
  kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA',
  michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND',
  ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI',
  wyoming: 'WY', 'district of columbia': 'DC',
};

function parseUserLocation(input: string): UserLocation {
  const raw = input.trim();
  if (!raw) {
    return { city: null, state: null, region: null, isNationalUS: false, isGlobal: false, hasLocationInput: false };
  }

  const text = raw.toLowerCase();
  const isGlobal = /\b(global|international|worldwide|world)\b/.test(text);
  const isNationalUS = /\b(national|nationwide|united states|u\.s\.|u\.s|usa|us)\b/.test(text);

  let city: string | null = null;
  let state: string | null = null;

  const cityStateMatch = raw.match(/^([^,]+),\s*([^,]+)$/);
  if (cityStateMatch) {
    const cityPart = cityStateMatch[1].trim();
    const statePart = cityStateMatch[2].trim().toLowerCase();
    const stateFromPart = STATE_NAME_TO_CODE[statePart] || (REGION_BY_STATE[statePart.toUpperCase()] ? statePart.toUpperCase() : null);
    if (stateFromPart && cityPart.length >= 2 && !/\b(national|global|international|rural|statewide)\b/i.test(cityPart)) {
      city = cityPart.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, ' ').trim();
      state = stateFromPart;
    }
  }

  if (!state) {
    for (const [name, code] of Object.entries(STATE_NAME_TO_CODE)) {
      if (text.includes(name)) {
        state = code;
        break;
      }
    }
  }

  if (!state) {
    const matches = raw.toUpperCase().match(/\b[A-Z]{2}\b/g) || [];
    for (const candidate of matches) {
      if (REGION_BY_STATE[candidate]) {
        state = candidate;
        break;
      }
    }
  }

  let region: string | null = state ? REGION_BY_STATE[state] : null;
  if (!region) {
    if (text.includes('northeast')) region = 'northeast';
    else if (text.includes('midwest')) region = 'midwest';
    else if (text.includes('south')) region = 'south';
    else if (text.includes('west')) region = 'west';
  }

  return {
    city,
    state,
    region,
    isNationalUS,
    isGlobal,
    hasLocationInput: true,
  };
}

function normalizeState(value: string | null | undefined): string | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase();
  if (REGION_BY_STATE[upper]) return upper;

  const lower = value.trim().toLowerCase();
  return STATE_NAME_TO_CODE[lower] || null;
}

function normalizeCity(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized || null;
}

function grantMatchesCityRequirement(userLocation: UserLocation, granteeCity: string | null, granteeState: string | null): boolean {
  // If no city specified, all grants pass
  if (!userLocation.city) return true;
  // If the user specified a state, allow all grantees in the same state
  // (not just the exact city). This prevents excluding valid regional matches.
  if (userLocation.state) {
    const state = normalizeState(granteeState);
    if (state && state === userLocation.state) return true;
  }
  // Also allow exact city match regardless
  const city = normalizeCity(granteeCity);
  if (city && city === userLocation.city) return true;
  // Reject grants with no location data or mismatched state/city
  return false;
}

function locationSimilarity(userLocation: UserLocation, granteeCity: string | null, granteeState: string | null, granteeCountry: string | null): number {
  if (userLocation.isGlobal) return 1;
  if (!userLocation.hasLocationInput) return 0.5;

  const state = normalizeState(granteeState);
  const country = (granteeCountry || '').trim().toUpperCase();
  const isUS = !country || country === 'US' || country === 'USA' || country === 'UNITED STATES';

  if (userLocation.city) {
    const city = normalizeCity(granteeCity);
    // Exact city + state match is the best
    if (city && city === userLocation.city && (!userLocation.state || (state && state === userLocation.state))) return 1;
    // Same state but different/unknown city — still a strong regional signal
    if (userLocation.state && state && state === userLocation.state) return 0.82;
  }

  if (userLocation.state && state && userLocation.state === state) return 1;

  if (userLocation.region && state && REGION_BY_STATE[state] === userLocation.region) {
    return 0.78;
  }

  if (userLocation.isNationalUS && isUS) return 0.65;

  if (userLocation.region && !state && isUS) return 0.48;

  if (!userLocation.state && !userLocation.region && isUS) return 0.5;

  return 0.2;
}

function funderLocationBaseline(userLocation: UserLocation, funderState: string | null): number {
  if (userLocation.isGlobal) return 0.75;
  if (!userLocation.hasLocationInput) return 0.5;

  const state = normalizeState(funderState);
  if (!state) {
    return userLocation.isNationalUS ? 0.58 : 0.4;
  }

  if (userLocation.state && userLocation.state === state) return 0.92;
  if (userLocation.region && REGION_BY_STATE[state] === userLocation.region) return 0.72;
  if (userLocation.isNationalUS) return 0.62;
  return 0.34;
}

function toNumericBudgetBand(budgetBand: BudgetBand): number | null {
  switch (budgetBand) {
    case 'under_250k':
      return 1;
    case '250k_1m':
      return 2;
    case '1m_5m':
      return 3;
    case 'over_5m':
      return 4;
    default:
      return null;
  }
}

function maxSingleGrantForBudgetBand(budgetBand: BudgetBand): number | null {
  switch (budgetBand) {
    case 'under_250k':
      return 25_000;
    case '250k_1m':
      return 100_000;
    case '1m_5m':
      return 500_000;
    case 'over_5m':
      return 500_000;
    default:
      return null;
  }
}

function grantPassesUserCap(grant: GrantRow, maxGrantAmount: number | null): boolean {
  if (!maxGrantAmount) return true;
  return typeof grant.grant_amount === 'number'
    && Number.isFinite(grant.grant_amount)
    && grant.grant_amount > 0
    && grant.grant_amount <= maxGrantAmount;
}

function formatUsd(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(amount);
}

function sizeSimilarity(userBand: number | null, granteeBand: number | null): number {
  if (!userBand) return 0.55;
  if (!granteeBand) return 0.45;

  const diff = Math.abs(userBand - granteeBand);
  if (diff === 0) return 1;
  if (diff === 1) return 0.68;
  if (diff === 2) return 0.26;
  return 0.08;
}

function parseVector(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const vec = value.filter((v) => typeof v === 'number') as number[];
  return vec.length ? vec : null;
}

function cosineSimilarity(a: number[], b: number[]): number | null {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return null;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }

  if (normA === 0 || normB === 0) return null;
  const cosine = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return clamp01((cosine + 1) / 2);
}

async function fetchMissionEmbedding(input: string): Promise<number[] | null> {
  if (!OPENAI_API_KEY) return null;

  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'text-embedding-3-small',
      input,
    }),
  });

  if (!res.ok) {
    return null;
  }

  const json = await res.json();
  const embedding = json?.data?.[0]?.embedding;
  if (!Array.isArray(embedding)) return null;
  const vec = embedding.filter((v: unknown) => typeof v === 'number') as number[];
  return vec.length ? vec : null;
}

function buildInFilter(ids: string[]): string {
  const quoted = ids.map((id) => `"${id.replace(/"/g, '')}"`);
  return encodeURIComponent(`(${quoted.join(',')})`);
}

/**
 * Batched sbFetch: splits a large `in.{filter}` query into smaller batches
 * to avoid exceeding HTTP/2 URL length limits (~8KB).
 *
 * @param pathTemplate  e.g. "foundation_filings?select=foundation_id&foundation_id=in.{{IN_FILTER}}&parse_status=eq.parsed&limit=50000"
 *                      Must contain {{IN_FILTER}} as a placeholder for the `in` filter value.
 * @param ids           The full array of IDs to filter on.
 * @param batchSize     Max IDs per request (default 60, keeps URLs safely under 4KB).
 * @returns             Merged JSON array from all batches.
 */
async function sbFetchBatched<T>(
  pathTemplate: string,
  ids: string[],
  batchSize = 60,
  init: SbFetchOptions = {},
): Promise<T[]> {
  if (ids.length === 0) return [];
  const fetchBatch = async (batch: string[]) => {
    const res = await sbFetch(pathTemplate.replace('{{IN_FILTER}}', buildInFilter(batch)), init);
    return res.status === 204 ? [] : res.json() as Promise<T[]>;
  };

  // If small enough for a single request, just do it
  if (ids.length <= batchSize) return fetchBatch(ids);

  // Split into batches and fetch some at a time: all at once, the 200 requests
  // for 6,000 funders wait for each other until they time out
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    batches.push(ids.slice(i, i + batchSize));
  }

  const results: T[][] = [];
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const i = next++;
      try {
        results[i] = await fetchBatch(batches[i]);
      } catch (e) {
        next = batches.length; // the others needn't go on
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: SB_FETCH_BATCHES_AT_ONCE }, worker));

  return results.flat();
}

function normalizeBudgetBand(input: unknown): BudgetBand {
  if (input === 'under_250k' || input === '250k_1m' || input === '1m_5m' || input === 'over_5m' || input === 'prefer_not_to_say') {
    return input;
  }
  return 'prefer_not_to_say';
}

function normalizeKeywords(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => typeof item === 'string' ? item.trim().toLowerCase() : '')
    .filter((item) => item.length > 0)
    .slice(0, 15);
}

function normalizePeerNonprofits(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const cleaned = input
    .map((item) => typeof item === 'string' ? item.trim() : '')
    // Apply camelCase splitting BEFORE lowercasing so "SitStayRead" → "Sit Stay Read" → "sit stay read"
    .map((item) => splitCamelCase(item).toLowerCase())
    .map((item) => item.replace(/\s+/g, ' ').trim())
    .filter((item) => item.length >= 3)
    .slice(0, 20);
  return uniqueStrings(cleaned);
}

function ilikeSafeToken(value: string): string {
  return value
    .replace(/[%_*(),'"`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNameForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split camelCase / PascalCase compound words into separate words.
 * "SitStayRead" → "Sit Stay Read", "BigBrothers" → "Big Brothers"
 * Does NOT split already-spaced text or ALL-CAPS words.
 */
function splitCamelCase(text: string): string {
  // Only apply to individual words (no spaces within the word)
  return text.replace(/\S+/g, (word) => {
    // Skip ALL-CAPS words like "YMCA", "SOS", short words, or already-lowercase
    if (word === word.toUpperCase() || word.length <= 3) return word;
    // Insert space before each uppercase letter that follows a lowercase letter
    return word.replace(/([a-z])([A-Z])/g, '$1 $2');
  });
}

function normalizePeerInput(raw: string): string {
  const extractedUrl = (raw.match(/https?:\/\/[^\s)]+/i) || [null])[0];
  const withoutUrls = raw
    .replace(/\(https?:\/\/[^\s)]+\)/gi, ' ')
    .replace(/https?:\/\/[^\s)]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (withoutUrls) return splitCamelCase(withoutUrls);
  if (!extractedUrl) return '';

  try {
    const hostname = new URL(extractedUrl).hostname.replace(/^www\./i, '');
    const hostWithoutTld = hostname.split('.').slice(0, -1).join('.') || hostname;
    return hostWithoutTld.replace(/[._-]+/g, ' ').trim();
  } catch {
    return '';
  }
}

function peerNameTokens(value: string): string[] {
  const normalized = normalizeNameForMatch(value);
  if (!normalized) return [];
  const tokens = normalized.split(' ').filter((token) => token.length >= 2);
  const trimmed = tokens.filter((token) => !PEER_NAME_SUFFIX_WORDS.has(token));
  return (trimmed.length ? trimmed : tokens).slice(0, 8);
}

/**
 * How much of the longer name the shorter one is, 0 if it has other words. Names
 * that differ only in spaces ("YouthCare") are the same.
 */
function nameOverlap(a: string, b: string): number {
  const [short, long] = [peerNameTokens(a), peerNameTokens(b)].sort((x, y) => x.length - y.length);
  if (short.join('') === long.join('')) return 1;
  return short.every((word) => long.includes(word)) ? short.length / long.length : 0;
}

const SPELLED_OUT = /\b(?:[a-z0-9][. ]+)+[a-z0-9]\b\.?/gi;

/** The name with "N.A.M.I." and "N A M I" as "NAMI", for choosing an organization. */
function joinInitials(name: string): string {
  return name.replace(SPELLED_OUT, (letters) => letters.replace(/[. ]/g, ''));
}

/** The name as the grant data mostly has it, for choosing an organization: "OBrien", "Childrens", "McCormick", "and". */
function plainName(name: string): string {
  return joinInitials(name).replace(/['’]/g, '').replace(/\bmc (?=[a-z])/gi, 'mc').replace(/&/g, ' and ');
}

/** "girls" of "Girls, Inc.": a word that finds too much without "Inc". Null for other names. */
function wordBeforeInc(name: string): string | null {
  const normalized = normalizeNameForMatch(joinPossessives(plainName(name)));
  return normalized.match(/^(?:the )?([a-z0-9]{3,}) inc(?:orporated)?$/)?.[1] ?? null;
}

/** The organizations ProPublica finds for a name. */
async function findListedOrganizations(name: string): Promise<Array<Record<string, unknown>>> {
  try {
    const res = await fetch(`${PROPUBLICA_API_BASE}/search.json?q=${encodeURIComponent(name)}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
      },
    });
    const json = res.ok ? await res.json() : null;
    const organizations: Array<Record<string, unknown>> = Array.isArray(json?.organizations) ? json.organizations : [];
    // An EIN is a number there, without the zeros it starts with.
    return organizations.map((org) => ({ ...org, ein: org.ein ? String(org.ein).padStart(9, '0') : null }));
  } catch {
    return []; // Best-effort only.
  }
}

/** The organizations with all these words in this order in their name that have grants here, those with the most first. */
async function findFundedOrganizations(name: string): Promise<Array<Record<string, unknown>>> {
  // \m: the first word starts one, or "Arc" would find "research". Without its last s, a word finds "Children's", "Childrens" and "Children S".
  const words = peerNameTokens(joinPossessives(plainName(name))).map((word) => word.replace(/([^s])s$/, '$1'));
  if (!words.some((word) => word.length >= 3)) return [];
  const patterns = [`\\m${words.join('.*')}`];
  // Of the names with "girls", few of those with most grants are of Girls Inc.
  if (wordBeforeInc(name)) patterns.push(`^(the )?${words[0]}s? inc(orporated)?\\M`);
  const found = await Promise.all(patterns.map(async (pattern) => {
    try {
      const res = await sbFetch(
        `org_search?select=ein,name,state,grant_count&kind=eq.recipient&grant_count=gt.0&match_name=match.${encodeURIComponent(pattern)}` +
        `&order=grant_count.desc&limit=${PEER_DB_SHARED_NAME_ORG_LIMIT}`,
        { timeoutMs: 3000 },
      );
      return await res.json() as Array<Record<string, unknown>>;
    } catch (error) {
      console.warn('match-funders: org_search lookup failed:', error);
      return []; // Best-effort only.
    }
  }));
  const organizations = [...new Map(found.flat().map((org) => [org.ein, org])).values()];
  // Grants to many organizations have an EIN such as 000000000.
  return organizations.filter((org) => !/^(\d)\1+$|^123456789$/.test(String(org.ein)));
}

/** The whole name for comparing, without "the" before it or "Inc" after it. */
function fullName(name: string): string {
  return normalizeNameForMatch(joinPossessives(plainName(name)))
    .replace(/^the | (inc|incorporated|llc|ltd|nfp|co|corp|corporation)$/g, '');
}

function pickBestPeerOrg(
  organizations: Array<Record<string, unknown>>,
  query: string,
  userLocation: UserLocation,
): Record<string, unknown> | null {
  const kindsOf = (name: string) =>
    name.split(' ').filter((word) => word.length > 3 && PEER_NAME_SUFFIX_WORDS.has(word)).map((word) => word.replace(/s$/, ''));
  const typedName = fullName(query);
  const grantCounts = new Map(organizations.filter((org) => org.grant_count).map((org) => [org.ein, Number(org.grant_count)]));
  let best: Record<string, unknown> | null = null;
  let bestScore = -Infinity;

  for (const org of organizations) {
    const name = typeof org?.name === 'string' ? org.name : '';
    if (!name) continue;
    // As written too: the S of "James S McDonnell" is an initial.
    const overlap = Math.max(
      nameOverlap(plainName(query), plainName(name)),
      nameOverlap(typedName, fullName(name)),
    );
    // Rather no organization than another one: the name is then looked up as typed.
    if (overlap <= 0.6) continue;

    const orgState = normalizeState(typeof org?.state === 'string' ? org.state : null);
    const orgCity = normalizeCity(typeof org?.city === 'string' ? org.city : null);

    let score = overlap * 4;
    if (fullName(name) === typedName) score += 0.5;
    // A hospital is not its foundation, if that is what was typed.
    const kinds = kindsOf(fullName(name));
    if (kindsOf(typedName).some((kind) => !kinds.includes(kind))) score -= 2;
    if (userLocation.state && orgState && userLocation.state === orgState) score += 2;
    if (userLocation.city && orgCity && userLocation.city === orgCity) score += 1.5;
    // Of several with the name, people mostly mean the one with the most grants.
    score += Math.log10(1 + (grantCounts.get(org.ein) ?? 0));

    const subseccd = typeof org?.subseccd === 'number' ? org.subseccd : null;
    if (subseccd === 3) score += 0.25;

    if (score > bestScore) {
      bestScore = score;
      best = org;
    }
  }

  return best;
}

/**
 * The organizations a name stands for when many local ones share it, as "YMCA" or
 * "Habitat for Humanity": those whose names start with it, in the project's state
 * if any are there. None if one organization is mostly meant.
 */
function organizationsSharingName(
  funded: Array<Record<string, unknown>>,
  query: string,
  userLocation: UserLocation,
): Array<Record<string, unknown>> {
  const key = (name: unknown) =>
    normalizeNameForMatch(joinPossessives(plainName(String(name)))).split(' ')
      .filter((word) => word !== 'the' && word !== 'and')
      .map((word) => word === 'incorporated' ? 'inc' : word.replace(/([^s])s$/, '$1')).join(' ');
  const grants = (org: Record<string, unknown>) => Number(org.grant_count) || 0;
  const typed = key(query);
  const sharing = funded.filter((org) => `${key(org.name)} `.startsWith(`${typed} `));
  const total = sharing.reduce((sum, org) => sum + grants(org), 0);
  const most = Math.max(0, ...sharing.filter((org) => fullName(String(org.name)) === fullName(query)).map(grants));
  // Of the grants to a national charity's name, itself has far more: CARE a fifth, the American Red Cross most.
  if (sharing.length < 20 || new Set(sharing.map((org) => org.state)).size < 10 || most >= total / 10) return [];

  const nearby = sharing.filter((org) =>
    userLocation.state && normalizeState(typeof org.state === 'string' ? org.state : null) === userLocation.state);
  return nearby.length ? nearby : sharing;
}

async function resolvePeerProfiles(
  peerInputs: string[],
  userLocation: UserLocation,
): Promise<PeerProfile[]> {
  // Resolve all peer profiles in PARALLEL (was sequential)
  const resolveOne = async (rawInput: string): Promise<PeerProfile | null> => {
    const cleaned = normalizePeerInput(rawInput);
    if (!cleaned) return null;

    // "J.D.R.F." has no words to look for, "JDRF" does.
    let canonicalName = peerNameTokens(cleaned).length ? cleaned : joinInitials(cleaned);
    if (!peerNameTokens(canonicalName).length) return null;

    let eins: string[] = [];
    let city: string | null = null;
    let state: string | null = null;
    let everywhere = false;
    let words: string[] | null = null;

    const [listed, funded] = await Promise.all([findListedOrganizations(cleaned), findFundedOrganizations(cleaned)]);
    const best = pickBestPeerOrg([...listed, ...funded], cleaned, userLocation);
    const sharing = organizationsSharingName(funded, cleaned, userLocation);
    if (sharing.length) {
      // Without the apostrophe, or "St. Mary's" would find "St Johns of Maryland".
      canonicalName = joinPossessives(joinInitials(cleaned));
      eins = [...(best ? [best] : []), ...sharing].map((org) => normalizedEin(String(org.ein || '')) || '');
      const stateOf = (org: Record<string, unknown> | null) => normalizeState(typeof org?.state === 'string' ? org.state : null);
      const nearby = !!userLocation.state && sharing.some((org) => stateOf(org) === userLocation.state);
      state = nearby ? userLocation.state : stateOf(best);
      const beforeInc = wordBeforeInc(cleaned);
      if (beforeInc) words = [beforeInc, 'inc'];
      // One word would find too much in every state, and
      // "United Way" has more grants than can be read in time: near the best one, if any, then.
      // Only the organizations found count, so a phrase like "Friends of" can pass and time out.
      const grantCount = (beforeInc ? sharing : funded).reduce((sum, org) => sum + (Number(org.grant_count) || 0), 0);
      everywhere = !nearby && (words ?? peerNameTokens(canonicalName)).length > 1 && grantCount <= PEER_DB_SHARED_NAME_GRANT_LIMIT;
    } else if (best) {
      // Looking for "Y M C A of Dayton" would leave out its initials, and find all of Dayton.
      if (joinInitials(String(best.name)) === best.name) canonicalName = best.name.trim() || canonicalName;
      eins = [normalizedEin(String(best.ein || '')) || ''];
      city = typeof best.city === 'string' ? best.city : null;
      state = normalizeState(typeof best.state === 'string' ? best.state : null);
    }

    return {
      input: rawInput,
      canonicalName,
      normalizedName: normalizeNameForMatch(canonicalName),
      tokenSignature: words ?? peerNameTokens(canonicalName),
      eins: uniqueStrings(eins),
      city,
      state,
      everywhere,
    };
  };

  const resolved = await Promise.all(peerInputs.map(resolveOne));
  const profiles = resolved.filter((p): p is PeerProfile => p !== null);
  // Many shared names divide the organizations between them, each keeping those with the most grants.
  // One like "Girls Inc" doesn't count: it has few.
  const shared = profiles.filter((profile) => profile.eins.length > 1 && profile.tokenSignature.at(-1) !== 'inc');
  for (const profile of shared) {
    profile.eins.splice(Math.min(PEER_DB_SHARED_NAME_ORG_LIMIT, Math.floor(PEER_DB_SHARED_NAMES_ORG_LIMIT / shared.length)));
  }

  const dedupedByEin = new Map<string, PeerProfile>();
  const dedupedByName = new Map<string, PeerProfile>();
  for (const profile of profiles) {
    if (profile.eins.length === 1) {
      if (!dedupedByEin.has(profile.eins[0])) dedupedByEin.set(profile.eins[0], profile);
      continue;
    }
    if (!dedupedByName.has(profile.normalizedName)) dedupedByName.set(profile.normalizedName, profile);
  }

  return [...dedupedByEin.values(), ...dedupedByName.values()];
}

function grantMatchesPeerLocation(userLocation: UserLocation, grant: GrantRow): boolean {
  if (!userLocation.hasLocationInput) return true;

  if (userLocation.city) {
    return grantMatchesCityRequirement(userLocation, grant.grantee_city, grant.grantee_state);
  }

  if (userLocation.state) {
    const grantState = normalizeState(grant.grantee_state);
    return !!grantState && grantState === userLocation.state;
  }

  return true;
}

function grantMatchesPeerProfile(grant: GrantRow, profile: PeerProfile): boolean {
  const grantEin = normalizedEin(grant.grantee_ein);
  if (grantEin && profile.eins.includes(grantEin)) return true;

  const grantNameNorm = normalizeNameForMatch(joinPossessives(grant.grantee_name || ''));
  if (!grantNameNorm) return false;
  if (!profile.tokenSignature.length) return false;

  if (profile.tokenSignature.at(-1) === 'inc') return hasWordsInOrder(grantNameNorm, profile.tokenSignature);
  return profile.tokenSignature.every((token) => grantNameNorm.includes(token));
}

function matchedPeerNamesForGrant(
  grant: GrantRow,
  peerProfiles: PeerProfile[],
  userLocation: UserLocation,
): string[] {
  const matchedProfiles = peerProfiles.filter((profile) => grantMatchesPeerProfile(grant, profile));
  if (!matchedProfiles.length) return [];

  // Exact EIN matches should survive even when filing rows omit city/state fields.
  const grantEin = normalizedEin(grant.grantee_ein);
  const hasExactEinMatch = !!grantEin && matchedProfiles.some((profile) => profile.eins.includes(grantEin));
  if (!hasExactEinMatch && !grantMatchesPeerLocation(userLocation, grant)) return [];

  return matchedProfiles.map((profile) => profile.canonicalName);
}

function chunkArray<T>(values: T[], chunkSize: number): T[][] {
  if (chunkSize <= 0) return [values];
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    chunks.push(values.slice(i, i + chunkSize));
  }
  return chunks;
}

function isSupabaseStatementTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return message.includes('57014') || message.toLowerCase().includes('statement timeout');
}

async function fetchPeerGrantsFromDatabase(
  peerProfiles: PeerProfile[],
  userLocation: UserLocation,
  deadlineAt: number = Number.POSITIVE_INFINITY,
  withDetails = false,
): Promise<{ grants: GrantRow[]; stats: Record<string, number> }> {
  const stats = {
    queries_attempted: 0,
    queries_succeeded: 0,
    queries_timed_out: 0,
    queries_failed: 0,
    rows_loaded: 0,
    timed_out_name_profiles: 0,
    timeout_fallback_candidate_foundations: 0,
    timeout_fallback_rows: 0,
    fallback_skipped_over_budget: 0,
  };
  const grantsByKey = new Map<string, GrantRow>();
  const granteesByKey = new Map<string, Grantee>();
  const selectColumns =
    'id,foundation_id,grant_year,grant_amount,grantee_name,grantee_ein,grantee_city,grantee_state,' +
    'grantee_country,purpose_text,ntee_code,mission_signal_text,grantee_budget_band';
  const orderAndYear = `&grant_year=gte.${MIN_GRANT_YEAR}&order=grant_year.desc,grant_amount.desc`;
  const basePath = `foundation_grants?select=${selectColumns}${orderAndYear}`;

  /** Keeps the first `room` of a search's grants, and after them only the first grant of each funder that has none among those kept. */
  const appendRows = (rows: GrantRow[], room = PEER_DB_MAX_GRANTS - grantsByKey.size) => {
    const full = grantsByKey.size + room;
    const funderIds = new Set<string>();
    for (const row of rows) {
      if (grantsByKey.size >= full && funderIds.has(row.foundation_id)) continue;
      funderIds.add(row.foundation_id);
      const key = `${row.foundation_id}|${row.id}`;
      if (!grantsByKey.has(key)) grantsByKey.set(key, row);
    }
  };

  /** Every grant of one search, newest first; of a search by words, those with the words in this order. A table query would stop at 1,000. */
  const peerGrants = async (
    search: { _eins: string[]; _max: number } | { _words: string; _state: string | null; _max: number },
    inOrder?: string[],
  ): Promise<{ rows: GrantRow[]; timedOut: boolean }> => {
    stats.queries_attempted += 1;
    try {
      const res = await sbFetch('rpc/peer_grants_short', {
        method: 'POST',
        body: JSON.stringify({ _since: MIN_GRANT_YEAR, _details: withDetails, ...search }),
      });
      const { grantees, grants } = await res.json() as ShortGrants;
      stats.queries_succeeded += 1;
      stats.rows_loaded += grants.length;
      const wanted = grantees.map(([name, ein]) => {
        if (inOrder && !hasWordsInOrder(name, inOrder)) return null;
        const key = `${ein}|${name}`;
        let grantee = granteesByKey.get(key);
        if (!grantee) granteesByKey.set(key, grantee = { name, ein });
        return grantee;
      });
      const rows: GrantRow[] = [];
      for (const [id, foundation_id, grant_year, grant_amount, place, described, purpose, ntee] of grants) {
        const grantee = wanted[place];
        if (!grantee) continue;
        rows.push({
          id, foundation_id, grant_year, grant_amount, grantee,
          grantee_name: grantee.name, grantee_ein: grantee.ein,
          grantee_city: null, grantee_state: null, grantee_country: null,
          purpose_text: purpose ?? null, ntee_code: ntee ?? null, mission_signal_text: null, grantee_budget_band: null,
          described: described === 1,
        });
      }
      return { rows, timedOut: false };
    } catch (error) {
      const timedOut = isSupabaseStatementTimeout(error);
      if (timedOut) stats.queries_timed_out += 1;
      else stats.queries_failed += 1;
      return { rows: [], timedOut };
    }
  };

  // The EIN and the name queries run together: neither needs the other's rows.
  // Of a shared name, only one organization is looked for here, and its name in one state.
  const einQueries = Promise.all(
    chunkArray(uniqueStrings(peerProfiles.flatMap((profile) => profile.eins.slice(0, 1))), PEER_DB_EIN_BATCH_SIZE)
      .map((batch) => peerGrants({ _eins: batch, _max: PEER_DB_EIN_QUERY_LIMIT })),
  );
  const nameLimit = Math.min(PEER_DB_NAME_QUERY_LIMIT, Math.floor(PEER_DB_MAX_GRANTS / peerProfiles.length));
  const nameResults = await Promise.all(
    peerProfiles.map(async (profile) => {
      const words = profile.tokenSignature;
      const nameQuery = granteeNameQuery(words);
      if (!nameQuery) return { profile, rows: [], timedOut: false };
      const { rows, timedOut } = await peerGrants({
        _words: nameQuery,
        _state: profile.state || userLocation.state || null,
        _max: nameLimit,
      }, words);
      return { profile, rows, timedOut };
    }),
  );

  // If there are too many, those of the largest searches are left out, never those by a peer's own EIN.
  for (const { rows } of await einQueries) appendRows(rows);
  for (const { rows } of nameResults.toSorted((a, b) => a.rows.length - b.rows.length)) appendRows(rows);

  const timedOutNameProfiles = nameResults.filter(({ timedOut }) => timedOut).map(({ profile }) => profile);

  if (timedOutNameProfiles.length && grantsByKey.size < PEER_DB_MAX_GRANTS) {
    if (Date.now() >= deadlineAt) {
      stats.fallback_skipped_over_budget = 1;
    }
  }
  if (timedOutNameProfiles.length && grantsByKey.size < PEER_DB_MAX_GRANTS && Date.now() < deadlineAt) {
    const locationHints = uniqueStrings(timedOutNameProfiles.flatMap((profile) => {
      const hints: string[] = [];
      if (profile.city && profile.state) {
        hints.push(`${profile.city}||${profile.state}`);
      }
      if (profile.state) {
        hints.push(`||${profile.state}`);
      }
      return hints;
    }));

    if (!locationHints.length && userLocation.state) {
      const city = userLocation.city || '';
      locationHints.push(`${city}||${userLocation.state}`);
    }

    const baseFunderSelect = 'id,total_giving,city,state';
    const candidateFoundationIds = new Set<string>();

    const sampleAcross = (rows: FunderRow[], max: number): FunderRow[] => {
      if (rows.length <= max) return rows;
      const sampled: FunderRow[] = [];
      for (let i = 0; i < max; i += 1) {
        const idx = Math.floor((i * rows.length) / max);
        sampled.push(rows[idx]);
      }
      return sampled;
    };

    for (const hint of locationHints.slice(0, 3)) {
      if (candidateFoundationIds.size >= PEER_DB_TIMEOUT_FALLBACK_FOUNDER_LIMIT) break;
      const [cityPart, statePart] = hint.split('||');
      if (!statePart) continue;

      const stateFilter = `&state=eq.${encodeURIComponent(statePart)}`;
      const cityFilter = cityPart
        ? `&city=ilike.*${encodeURIComponent(ilikeSafeToken(cityPart))}*`
        : '';

      try {
        const [givingRes, nameRes] = await Promise.all([
          sbFetch(
            `funders?select=${baseFunderSelect}&type=eq.foundation${stateFilter}${cityFilter}` +
            `&order=total_giving.desc.nullslast&limit=220`,
          ),
          sbFetch(
            `funders?select=${baseFunderSelect}&type=eq.foundation${stateFilter}${cityFilter}` +
            `&order=name.asc&limit=220`,
          ),
        ]);
        const givingRows = await givingRes.json() as FunderRow[];
        const nameRows = await nameRes.json() as FunderRow[];
        const selected = [
          ...givingRows.slice(0, 130),
          ...sampleAcross(nameRows, 90),
        ];
        for (const row of selected) {
          if (candidateFoundationIds.size >= PEER_DB_TIMEOUT_FALLBACK_FOUNDER_LIMIT) break;
          if (!row?.id) continue;
          candidateFoundationIds.add(row.id);
        }
      } catch {
        // Best-effort fallback only.
      }
    }

    const tokenClauses = uniqueStrings(
      timedOutNameProfiles.flatMap((profile) =>
        profile.tokenSignature
          .filter((token) => token.length >= 3 && token !== 'inc')
          .map((token) => `grantee_name.ilike.*${ilikeSafeToken(token)}*`),
      ),
    ).slice(0, 10);

    stats.timed_out_name_profiles = timedOutNameProfiles.length;
    stats.timeout_fallback_candidate_foundations = candidateFoundationIds.size;

    if (tokenClauses.length && candidateFoundationIds.size) {
      const batchQuery = async (ids: string[]): Promise<GrantRow[]> => {
        if (!ids.length || grantsByKey.size >= PEER_DB_MAX_GRANTS) return [];
        const inFilter = buildInFilter(ids);
        const queryPath =
          `${basePath}&foundation_id=in.${inFilter}` +
          `&or=${encodeURIComponent(`(${tokenClauses.join(',')})`)}` +
          `&limit=${PEER_DB_TIMEOUT_FALLBACK_QUERY_LIMIT}`;

        stats.queries_attempted += 1;
        try {
          const res = await sbFetch(queryPath);
          // With the ids as the searches give them, to know the same grant.
          const rows = (await res.json() as GrantRow[]).map((row) => ({ ...row, id: row.id.slice(0, 13) }));
          stats.queries_succeeded += 1;
          stats.rows_loaded += rows.length;
          return rows;
        } catch (error) {
          // Do NOT recursively bisect on timeout — a single slow batch would otherwise
          // spawn log₂(N) more queries and amplify overall latency past the request
          // deadline. Record and skip.
          if (isSupabaseStatementTimeout(error)) {
            stats.queries_timed_out += 1;
          } else {
            stats.queries_failed += 1;
          }
          return [];
        }
      };

      // --- PARALLEL fallback batch queries ---
      const fallbackBatches = chunkArray(
        [...candidateFoundationIds],
        PEER_DB_TIMEOUT_FALLBACK_BATCH_SIZE,
      );
      const fallbackResults = await Promise.all(
        fallbackBatches.map((batch) => batchQuery(batch)),
      );
      for (const rows of fallbackResults) {
        if (grantsByKey.size >= PEER_DB_MAX_GRANTS) break;
        stats.timeout_fallback_rows += rows.length;
        appendRows(rows);
      }
    }
  }

  // The rest of the shared names waits for all of those, and runs a few at a time: all at
  // once, they take so long that other peers' searches time out.
  const moreEins = chunkArray(uniqueStrings(peerProfiles.flatMap((profile) => profile.eins.slice(1))), PEER_DB_EIN_BATCH_SIZE);
  const worker = async () => {
    while (moreEins.length && Date.now() < deadlineAt) {
      appendRows((await peerGrants({ _eins: moreEins.shift() || [], _max: PEER_DB_EIN_QUERY_LIMIT })).rows);
    }
  };
  await Promise.all(Array.from({ length: PEER_DB_SHARED_NAME_SEARCHES_AT_ONCE }, worker));
  // The searches of every state read the most, so they are last and one at a time.
  // Without any state, the first one was of every state already.
  const everywhere = peerProfiles.filter((profile) => profile.everywhere && (profile.state || userLocation.state));
  const tried = new Set<PeerProfile>();
  // The first one can start until the deadline, the others only with time to spare.
  let startBefore = deadlineAt;
  while (everywhere.length && Date.now() < startBefore) {
    startBefore = deadlineAt - PEER_DB_EVERY_STATE_TIME_MS;
    const profile = everywhere.shift()!;
    const words = profile.tokenSignature;
    // All are read to find the newest, so fewer would not be found faster.
    const { rows, timedOut } = await peerGrants({ _words: granteeNameQuery(words) || '', _state: null, _max: PEER_DB_MAX_GRANTS }, words);
    if (timedOut && !tried.has(profile)) {
      // Once more after the others: much of what it reads is in memory now.
      tried.add(profile);
      everywhere.push(profile);
      continue;
    }
    // Each of those left can have as many.
    const room = Math.max(0, Math.floor((PEER_DB_MAX_GRANTS - grantsByKey.size) / (everywhere.length + 1)));
    appendRows(rows, room);
  }

  return {
    grants: [...grantsByKey.values()],
    stats,
  };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.trim().length > 0))];
}

function coerceStringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((v) => typeof v === 'string') as string[] : [];
}

const ORGANIZATION_HINT_WORDS = new Set([
  'academy', 'agency', 'alliance', 'arts', 'association', 'bank', 'board', 'bureau', 'camp', 'care',
  'center', 'centre', 'charity', 'children', 'church', 'city', 'clinic', 'coalition', 'college', 'commission',
  'committee', 'community', 'company', 'corp', 'corporation', 'council', 'county', 'department', 'district',
  'education', 'enterprise', 'fellowship', 'foundation', 'fund', 'group', 'health', 'hospital', 'institute',
  'library', 'llc', 'ltd', 'ministries', 'ministry', 'museum', 'network', 'nonprofit', 'office', 'organization',
  'partners', 'partnership', 'program', 'project', 'relief', 'research', 'school', 'service', 'services',
  'society', 'systems', 'team', 'theater', 'theatre', 'trust', 'university',
  'inc', 'incorporated',
]);

function missionSignalText(grant: GrantRow): string {
  return [grant.mission_signal_text || '', grant.purpose_text || '', grant.ntee_code || '']
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasMissionEvidence(grant: GrantRow): boolean {
  const signal = missionSignalText(grant);
  return signal.length >= 16;
}

function isLikelyIndividualGrantee(grant: GrantRow): boolean {
  if (normalizedEin(grant.grantee_ein)) return false;

  const normalized = grant.grantee_name
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return true;

  const lower = normalized.toLowerCase();
  const tokens = lower.split(' ').filter(Boolean);
  if (tokens.length < 2 || tokens.length > 4) return false;
  if (/[0-9&/]/.test(lower)) return false;

  if (tokens.some((token) => ORGANIZATION_HINT_WORDS.has(token))) return false;
  if (tokens.some((token) => token.length <= 1 || token.length > 16)) return false;
  if (!tokens.every((token) => /^[a-z'-]+$/.test(token))) return false;

  // Name-like pattern with no EIN and no mission evidence => likely an individual.
  if (!hasMissionEvidence(grant)) return true;

  return false;
}

function isEligibleOrganizationGrant(grant: GrantRow): boolean {
  if (isLikelyIndividualGrantee(grant)) return false;
  return hasMissionEvidence(grant);
}

function extractYearAnchors(html: string): Array<{ idx: number; year: number }> {
  const anchors: Array<{ idx: number; year: number }> = [];
  const re = /id=['"]filing(\d{4})['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    anchors.push({ idx: m.index, year: Number.parseInt(m[1], 10) });
  }
  return anchors;
}

function findYearForIndex(yearAnchors: Array<{ idx: number; year: number }>, idx: number): number | null {
  let year: number | null = null;
  for (const y of yearAnchors) {
    if (y.idx <= idx) year = y.year;
    else break;
  }
  return year;
}

function extractObjectIdsFromOrgPage(html: string): Array<{ objectId: string; taxYear: number; xmlUrl: string }> {
  const yearAnchors = extractYearAnchors(html);
  const entries: Array<{ objectId: string; taxYear: number; xmlUrl: string }> = [];
  const re = /data-href="\/nonprofits\/organizations\/\d+\/(\d+)\/([^"\/?#]+)"/g;
  const seen = new Set<string>();

  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const objectId = m[1];
    const formName = m[2];
    if (formName !== 'IRS990PF') continue;
    if (seen.has(objectId)) continue;
    seen.add(objectId);

    const year = findYearForIndex(yearAnchors, m.index);
    if (!year || year < MIN_GRANT_YEAR) continue;

    entries.push({
      objectId,
      taxYear: year,
      xmlUrl: `https://projects.propublica.org/nonprofits/download-xml?object_id=${objectId}`,
    });
  }

  return entries;
}

function sanitizeXml(xml: string): string {
  return xml
    .replace(/<\/?[a-zA-Z0-9_]+:/g, (tag) => tag.replace(':', ''))
    .replace(/\r/g, '');
}

function pickTag(block: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : null;
}

function parseGrantBlocksFromXml(xml: string): Array<Omit<GrantRow, 'id' | 'foundation_id'>> {
  const grants: Array<Omit<GrantRow, 'id' | 'foundation_id'>> = [];
  const re = /<GrantOrContributionPdDurYrGrp>([\s\S]*?)<\/GrantOrContributionPdDurYrGrp>/gi;
  let m: RegExpExecArray | null;

  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const granteeName =
      pickTag(block, 'BusinessNameLine1Txt')
      || pickTag(block, 'RecipientPersonNm')
      || pickTag(block, 'RecipientBusinessName')
      || null;
    if (!granteeName) continue;

    const grantAmount = asNumber(pickTag(block, 'Amt'));
    const purposeText = pickTag(block, 'GrantOrContributionPurposeTxt');
    const city = pickTag(block, 'CityNm');
    const state = pickTag(block, 'StateAbbreviationCd');
    const country = pickTag(block, 'CountryCd');
    const recipientEin = normalizedEin(pickTag(block, 'EIN'));

    grants.push({
      grant_year: MIN_GRANT_YEAR,
      grant_amount: grantAmount,
      grantee_name: granteeName,
      grantee_ein: recipientEin,
      grantee_city: city,
      grantee_state: state,
      grantee_country: country || (state ? 'US' : null),
      purpose_text: purposeText,
      ntee_code: null,
      mission_signal_text: purposeText,
      grantee_budget_band: null,
    });
  }

  return grants;
}

function asNumber(value: string | null): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    });
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, ' ');
}

function parseLooseAmount(value: string | null): number | null {
  if (!value) return null;
  const cleaned = value.replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const amount = Number(cleaned);
  return Number.isFinite(amount) ? amount : null;
}

function parseTaxYearFromObjectId(objectId: string): number | null {
  if (!/^\d{4}/.test(objectId)) return null;
  const filingYear = Number.parseInt(objectId.slice(0, 4), 10);
  if (!Number.isFinite(filingYear) || filingYear < 2000 || filingYear > 2100) return null;
  return filingYear - 1;
}

function parseTaxYearFromFullTextHtml(html: string, objectId: string): number | null {
  const titleYear = html.match(/<title>\s*TY\s+(\d{4})\s+Form/i)?.[1];
  if (titleYear) {
    const parsed = Number.parseInt(titleYear, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return parseTaxYearFromObjectId(objectId);
}

function extractPeerFullTextCandidates(searchHtml: string): PeerFullTextCandidate[] {
  const candidates: PeerFullTextCandidate[] = [];
  const seen = new Set<string>();
  const linkRe = /(href|data-href)="\/nonprofits\/organizations\/(\d{9})\/(\d+)\/(IRS990ScheduleI|IRS990PF)"/g;
  let m: RegExpExecArray | null;

  while ((m = linkRe.exec(searchHtml)) !== null) {
    const foundationEin = normalizedEin(m[2]);
    const objectId = m[3];
    const formName = m[4] as 'IRS990ScheduleI' | 'IRS990PF';
    if (!foundationEin) continue;

    const key = `${foundationEin}:${objectId}:${formName}`;
    if (seen.has(key)) continue;
    seen.add(key);

    candidates.push({
      foundationEin,
      objectId,
      formName,
    });
  }

  return candidates;
}

function extractPeerFullTextNextPath(searchHtml: string): string | null {
  const relMatch = searchHtml.match(/<link[^>]+rel="next"[^>]+href="([^"]+)"/i);
  if (relMatch?.[1]) return decodeHtmlEntities(relMatch[1]);

  const anchorMatch = searchHtml.match(
    /<a[^>]+href="([^"]*\/nonprofits\/full_text_search[^"]*page=\d+[^"]*)"[^>]*>\s*(?:Next|›)\s*<\/a>/i,
  );
  if (anchorMatch?.[1]) return decodeHtmlEntities(anchorMatch[1]);

  return null;
}

function parseScheduleIFullTextPage(html: string, objectId: string): ParsedScheduleIPage {
  const spanRe = /<span[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/span>/gi;
  const spans: Array<{ id: string; text: string }> = [];

  let m: RegExpExecArray | null;
  while ((m = spanRe.exec(html)) !== null) {
    const id = m[1];
    const text = decodeHtmlEntities(stripHtml(m[2])).replace(/\s+/g, ' ').trim();
    if (!id || !text) continue;
    spans.push({ id, text });
  }

  const filerName = spans.find((span) =>
    /\/ReturnHeader\[1\]\/Filer\[1\]\/BusinessName\[1\]\/BusinessNameLine1Txt\[1\]$/i.test(span.id),
  )?.text || null;
  const filerCity = spans.find((span) =>
    /\/ReturnHeader\[1\]\/Filer\[1\]\/USAddress\[1\]\/CityNm\[1\]$/i.test(span.id),
  )?.text || null;
  const filerState = spans.find((span) =>
    /\/ReturnHeader\[1\]\/Filer\[1\]\/USAddress\[1\]\/StateAbbreviationCd\[1\]$/i.test(span.id),
  )?.text || null;

  const rowMap = new Map<number, Partial<ParsedScheduleIGrant>>();
  for (const span of spans) {
    const idxMatch = span.id.match(/\/RecipientTable\[(\d+)\]\//i);
    if (!idxMatch) continue;
    const idx = Number.parseInt(idxMatch[1], 10);
    if (!Number.isFinite(idx)) continue;

    const row = rowMap.get(idx) || {};
    if (/\/RecipientBusinessName\[1\]\/BusinessNameLine1Txt\[1\]$/i.test(span.id)) {
      row.grantee_name = span.text;
    } else if (/\/RecipientEIN\[1\]$/i.test(span.id)) {
      row.grantee_ein = normalizedEin(span.text);
    } else if (/\/USAddress\[1\]\/CityNm\[1\]$/i.test(span.id)) {
      row.grantee_city = span.text;
    } else if (/\/USAddress\[1\]\/StateAbbreviationCd\[1\]$/i.test(span.id)) {
      row.grantee_state = span.text;
    } else if (/\/ForeignAddress\[1\]\/CountryCd\[1\]$/i.test(span.id)) {
      row.grantee_country = span.text.toUpperCase();
    } else if (/\/CashGrantAmt\[1\]$/i.test(span.id)) {
      row.grant_amount = parseLooseAmount(span.text);
    } else if (/\/PurposeOfGrantTxt\[1\]$/i.test(span.id)) {
      row.purpose_text = span.text;
    }

    rowMap.set(idx, row);
  }

  const grants: ParsedScheduleIGrant[] = [];
  for (const row of rowMap.values()) {
    const granteeName = (row.grantee_name || '').trim();
    if (!granteeName) continue;
    grants.push({
      grantee_name: granteeName,
      grantee_ein: row.grantee_ein || null,
      grantee_city: row.grantee_city || null,
      grantee_state: row.grantee_state || null,
      grantee_country: row.grantee_country || (row.grantee_state ? 'US' : null),
      grant_amount: typeof row.grant_amount === 'number' ? row.grant_amount : null,
      purpose_text: row.purpose_text || null,
    });
  }

  return {
    taxYear: parseTaxYearFromFullTextHtml(html, objectId),
    filerName,
    filerCity,
    filerState,
    grants,
  };
}

async function fetchOrganizationSummaryByEin(
  foundationEin: string,
): Promise<{
  name: string | null;
  city: string | null;
  state: string | null;
  foundationCode: number | null;
  subsectionCode: number | null;
}> {
  try {
    const res = await fetch(`${PROPUBLICA_API_BASE}/organizations/${foundationEin}.json`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
      },
    });
    if (!res.ok) {
      return { name: null, city: null, state: null, foundationCode: null, subsectionCode: null };
    }
    const json = await res.json();
    const org = json?.organization || {};
    return {
      name: typeof org?.name === 'string' ? org.name : null,
      city: typeof org?.city === 'string' ? org.city : null,
      state: typeof org?.state === 'string' ? org.state : null,
      foundationCode: typeof org?.foundation_code === 'number' ? org.foundation_code : null,
      subsectionCode: typeof org?.subsection_code === 'number' ? org.subsection_code : null,
    };
  } catch {
    return { name: null, city: null, state: null, foundationCode: null, subsectionCode: null };
  }
}

async function fetchPeerMatchesViaFullTextSearch(
  peerProfiles: PeerProfile[],
  userLocation: UserLocation,
  deadlineMs: number,
): Promise<PeerFullTextMatchSet[]> {
  const queryTerms = uniqueStrings(peerProfiles.flatMap((profile) => {
    const terms: string[] = [];
    const [ein] = profile.eins;
    if (ein) {
      terms.push(ein);
      terms.push(`${ein.slice(0, 2)}-${ein.slice(2)}`);
    }
    terms.push(profile.canonicalName);
    terms.push(normalizePeerInput(profile.input));
    return terms;
  }))
    .filter((term) => term.length >= 3)
    .slice(0, PEER_FULL_TEXT_MAX_QUERY_TERMS);

  if (!queryTerms.length) return [];

  // --- PARALLEL full text search across all query terms ---
  const candidateMap = new Map<string, PeerFullTextCandidate>();

  const searchOneTerm = async (term: string): Promise<PeerFullTextCandidate[]> => {
    const results: PeerFullTextCandidate[] = [];
    const query = /\s/.test(term) ? `"${term}"` : term;
    let nextUrl: string | null = `${PROPUBLICA_FULL_TEXT_SEARCH}?q=${encodeURIComponent(query)}`;

    for (let page = 1; page <= PEER_FULL_TEXT_MAX_PAGES_PER_QUERY; page++) {
      if (!nextUrl) break;
      if (Date.now() > deadlineMs) break;

      try {
        const res = await fetch(nextUrl, {
          headers: {
            Accept: 'text/html',
            'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
          },
        });
        if (!res.ok) break;

        const html = await res.text();
        const candidates = extractPeerFullTextCandidates(html);
        for (const candidate of candidates) results.push(candidate);

        const nextPath = extractPeerFullTextNextPath(html);
        nextUrl = nextPath
          ? nextPath.startsWith('http')
            ? nextPath
            : `https://projects.propublica.org${nextPath}`
          : null;
      } catch {
        break;
      }
    }
    return results;
  };

  const termResults = await Promise.all(queryTerms.map(searchOneTerm));
  for (const candidates of termResults) {
    for (const candidate of candidates) {
      const key = `${candidate.foundationEin}:${candidate.objectId}:${candidate.formName}`;
      if (candidateMap.has(key)) continue;
      candidateMap.set(key, candidate);
      if (candidateMap.size >= PEER_FULL_TEXT_MAX_CANDIDATES) break;
    }
    if (candidateMap.size >= PEER_FULL_TEXT_MAX_CANDIDATES) break;
  }

  // --- PARALLEL candidate fetches with concurrency limit of 6 ---
  const matchesByEin = new Map<string, PeerFullTextMatchSet>();
  const seenGrantKeys = new Set<string>();

  type CandidateFetchResult = {
    candidate: PeerFullTextCandidate;
    parsedTaxYear: number | null;
    parsedGrants: ParsedScheduleIGrant[];
    filerName: string | null;
    filerCity: string | null;
    filerState: string | null;
  };

  const fetchOneCandidate = async (candidate: PeerFullTextCandidate): Promise<CandidateFetchResult | null> => {
    try {
      let parsedTaxYear: number | null = null;
      let parsedGrants: ParsedScheduleIGrant[] = [];
      let filerName: string | null = null;
      let filerCity: string | null = null;
      let filerState: string | null = null;

      if (candidate.formName === 'IRS990PF') {
        const xmlRes = await fetch(
          `https://projects.propublica.org/nonprofits/download-xml?object_id=${candidate.objectId}`,
          {
            headers: {
              Accept: 'application/xml,text/xml,text/html',
              'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
            },
          },
        );
        if (!xmlRes.ok) return null;
        const rawXml = await xmlRes.text();
        if (!rawXml.trim().startsWith('<?xml')) return null;

        parsedTaxYear = parseTaxYearFromObjectId(candidate.objectId);
        parsedGrants = parseGrantBlocksFromXml(sanitizeXml(rawXml)).map((grant) => ({
          grantee_name: grant.grantee_name,
          grantee_ein: grant.grantee_ein,
          grantee_city: grant.grantee_city,
          grantee_state: grant.grantee_state,
          grantee_country: grant.grantee_country,
          grant_amount: grant.grant_amount,
          purpose_text: grant.purpose_text,
        }));
      } else {
        const fullTextRes = await fetch(
          `${PROPUBLICA_FULL_TEXT_BASE}/${candidate.objectId}/${candidate.formName}`,
          {
            headers: {
              Accept: 'text/html',
              'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
            },
          },
        );
        if (!fullTextRes.ok) return null;
        const fullTextHtml = await fullTextRes.text();
        const parsed = parseScheduleIFullTextPage(fullTextHtml, candidate.objectId);
        parsedTaxYear = parsed.taxYear;
        parsedGrants = parsed.grants;
        filerName = parsed.filerName;
        filerCity = parsed.filerCity;
        filerState = parsed.filerState;
      }

      return { candidate, parsedTaxYear, parsedGrants, filerName, filerCity, filerState };
    } catch {
      return null;
    }
  };

  // Concurrency-limited parallel fetch (max 6 at a time)
  const candidateList = [...candidateMap.values()].slice(0, PEER_FULL_TEXT_MAX_FETCHES);
  const CONCURRENCY = 6;
  const fetchResults: (CandidateFetchResult | null)[] = [];
  for (let i = 0; i < candidateList.length; i += CONCURRENCY) {
    if (Date.now() > deadlineMs) break;
    const chunk = candidateList.slice(i, i + CONCURRENCY);
    const chunkResults = await Promise.all(chunk.map(fetchOneCandidate));
    fetchResults.push(...chunkResults);
  }

  for (const result of fetchResults) {
    if (!result) continue;
    const { candidate, parsedTaxYear, parsedGrants, filerName, filerCity, filerState } = result;
    if (!parsedTaxYear || parsedTaxYear < MIN_GRANT_YEAR) continue;
    if (!parsedGrants.length) continue;

    for (const parsedGrant of parsedGrants) {
      const grantRowBase: GrantRow = {
        id: `live:ft:${candidate.foundationEin}:${candidate.objectId}:${parsedGrant.grantee_name}`,
        foundation_id: `ein:${candidate.foundationEin}`,
        grant_year: parsedTaxYear,
        grant_amount: parsedGrant.grant_amount,
        grantee_name: parsedGrant.grantee_name,
        grantee_ein: parsedGrant.grantee_ein,
        grantee_city: parsedGrant.grantee_city,
        grantee_state: parsedGrant.grantee_state,
        grantee_country: parsedGrant.grantee_country,
        purpose_text: parsedGrant.purpose_text,
        ntee_code: null,
        mission_signal_text: parsedGrant.purpose_text,
        grantee_budget_band: null,
      };

      if (isLikelyIndividualGrantee(grantRowBase)) continue;
      if (!matchedPeerNamesForGrant(grantRowBase, peerProfiles, userLocation).length) continue;

      const dedupeKey = [
        candidate.foundationEin,
        parsedTaxYear,
        normalizedEin(grantRowBase.grantee_ein) || '',
        normalizeNameForMatch(grantRowBase.grantee_name),
        grantRowBase.grant_amount || '',
      ].join('|');
      if (seenGrantKeys.has(dedupeKey)) continue;
      seenGrantKeys.add(dedupeKey);

      const entry = matchesByEin.get(candidate.foundationEin) || {
        foundationEin: candidate.foundationEin,
        foundationName: filerName,
        foundationCity: filerCity,
        foundationState: filerState,
        foundationCode: null,
        subsectionCode: null,
        grants: [],
      };
      const grantIndex = entry.grants.length + 1;
      entry.grants.push({
        ...grantRowBase,
        id: `live:ft:${candidate.foundationEin}:${candidate.objectId}:${grantIndex}`,
      });
      if (!entry.foundationName && filerName) entry.foundationName = filerName;
      if (!entry.foundationCity && filerCity) entry.foundationCity = filerCity;
      if (!entry.foundationState && filerState) entry.foundationState = filerState;
      matchesByEin.set(candidate.foundationEin, entry);
    }
  }

  // --- PARALLEL organization summaries ---
  const entriesNeedingSummary = [...matchesByEin.values()].slice(0, 20);
  const summaries = await Promise.all(
    entriesNeedingSummary.map((entry) => fetchOrganizationSummaryByEin(entry.foundationEin)),
  );
  for (let i = 0; i < entriesNeedingSummary.length; i++) {
    const entry = entriesNeedingSummary[i];
    const summary = summaries[i];
    if (!entry.foundationName && summary.name) entry.foundationName = summary.name;
    if (!entry.foundationCity && summary.city) entry.foundationCity = summary.city;
    if (!entry.foundationState && summary.state) entry.foundationState = summary.state;
    if (entry.foundationCode === null && typeof summary.foundationCode === 'number') {
      entry.foundationCode = summary.foundationCode;
    }
    if (entry.subsectionCode === null && typeof summary.subsectionCode === 'number') {
      entry.subsectionCode = summary.subsectionCode;
    }
  }

  const isFoundationLike = (entry: PeerFullTextMatchSet): boolean => {
    const name = (entry.foundationName || '').toLowerCase();
    const nameHint = /\bfoundation\b|\bfund\b|\btrust\b|\bgrant\b|\bphilanthrop/i.test(name);
    return (entry.foundationCode !== null && entry.foundationCode > 0) || nameHint;
  };

  return [...matchesByEin.values()]
    .filter((entry) => entry.grants.length > 0)
    .filter((entry) => isFoundationLike(entry));
}

async function fetchLivePeerGrantsForFoundation(
  foundation: FunderRow,
  peerProfiles: PeerProfile[],
  userLocation: UserLocation,
  deadlineMs: number,
): Promise<GrantRow[]> {
  const foundationEin = normalizedEin(foundation.foundation_ein || foundation.id);
  if (!foundationEin) return [];

  if (Date.now() > deadlineMs) return [];

  try {
    const orgRes = await fetch(`${PROPUBLICA_ORG_BASE}/${foundationEin}`, {
      headers: {
        Accept: 'text/html',
        'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
      },
    });
    if (!orgRes.ok) return [];
    const orgHtml = await orgRes.text();
    const filings = extractObjectIdsFromOrgPage(orgHtml)
      .sort((a, b) => b.taxYear - a.taxYear)
      .slice(0, PEER_LIVE_QUERY_MAX_FILINGS_PER_FOUNDATION);

    const matched: GrantRow[] = [];
    let localIndex = 0;

    for (const filing of filings) {
      if (Date.now() > deadlineMs) break;
      const xmlRes = await fetch(filing.xmlUrl, {
        headers: {
          Accept: 'application/xml,text/xml,text/html',
          'User-Agent': 'FunderMatchBot/1.0 (+https://fundermatch.org)',
        },
      });
      if (!xmlRes.ok) continue;
      const rawXml = await xmlRes.text();
      if (!rawXml.trim().startsWith('<?xml')) continue;

      const grants = parseGrantBlocksFromXml(sanitizeXml(rawXml));
      for (const grant of grants) {
        const grantRow: GrantRow = {
          id: `live:${foundation.id}:${filing.objectId}:${localIndex++}`,
          foundation_id: foundation.id,
          grant_year: filing.taxYear,
          grant_amount: grant.grant_amount,
          grantee_name: grant.grantee_name,
          grantee_ein: grant.grantee_ein,
          grantee_city: grant.grantee_city,
          grantee_state: grant.grantee_state,
          grantee_country: grant.grantee_country,
          purpose_text: grant.purpose_text,
          ntee_code: grant.ntee_code,
          mission_signal_text: grant.mission_signal_text,
          grantee_budget_band: grant.grantee_budget_band,
        };

        if (isLikelyIndividualGrantee(grantRow)) continue;
        if (!matchedPeerNamesForGrant(grantRow, peerProfiles, userLocation).length) continue;

        matched.push(grantRow);
      }
    }

    return matched;
  } catch {
    return [];
  }
}

function grantMatchReasons(
  grant: ScoredGrant,
  userLocation: UserLocation,
  userBand: number | null,
  maxGrantAmount: number | null,
): string[] {
  const reasons: string[] = [];

  if (grant.missionScore >= 0.6) {
    reasons.push('Similar program area');
  }

  const isSameCity = !!(
    userLocation.city
    && normalizeCity(grant.grant.grantee_city)
    && normalizeCity(grant.grant.grantee_city) === userLocation.city
  );
  if (isSameCity) {
    reasons.push('Same city served');
  } else if (grant.locationScore >= 0.95) {
    reasons.push('Same state served');
  } else if (grant.locationScore >= 0.72) {
    reasons.push('Same region served');
  } else if (grant.locationScore >= 0.62 && userLocation.hasLocationInput) {
    reasons.push('Same country served');
  }

  if (userBand && grant.sizeScore >= 0.95) {
    reasons.push('Similar budget band');
  } else if (userBand && grant.sizeScore >= 0.65) {
    reasons.push('Adjacent budget band');
  }

  if (maxGrantAmount && grantPassesUserCap(grant.grant, maxGrantAmount)) {
    reasons.push('Grant size is <=10% of your budget');
  }

  if (reasons.length === 0) {
    reasons.push('Recent grant shows partial mission overlap');
  }

  return reasons.slice(0, 2);
}

function funderCorpusTokens(funder: FunderRow): Set<string> {
  const focus = coerceStringArray(funder.focus_areas).join(' ');
  const corpus = [funder.name, funder.description || '', focus, funder.ntee_code || ''].join(' ');
  return tokenize(corpus);
}

function baselineMissionScore(userTokens: Set<string>, funderTokens: Set<string>): number {
  const score = lexicalSimilarity(userTokens, funderTokens);
  if (score > 0) return score;
  return 0.22;
}

// === Inline suggest-peers logic ===

const SUGGEST_PEER_STOP_WORDS = new Set([
  'a','an','the','and','or','but','in','on','at','to','for','of','with',
  'by','from','is','are','was','were','be','been','being','have','has',
  'had','do','does','did','will','would','shall','should','may','might',
  'can','could','that','which','who','whom','this','these','those','it',
  'its','we','our','us','they','their','them','he','she','his','her',
  'not','no','nor','so','as','if','than','then','too','very','just',
  'about','also','into','over','such','through','during','before','after',
  'above','below','between','under','again','further','once','here',
  'there','when','where','why','how','all','each','every','both','few',
  'more','most','other','some','any','only','own','same','up','down',
  'out','off','while','because','until','what',
  'provide','providing','program','programs','services','service','support',
  'community','communities','organization','organizations','mission',
  'help','helps','helping','people','individuals','including','based',
  'area','areas','work','working','dedicated','committed','focus','focused',
  'focuses','serve','serving','served','across','within','offer','offering',
  'offers','ensure','promote','create','address','need','needs','access',
  'improve','improving','build','building','develop','developing',
  'desc','complex','use','achieve','achieving','highest','high','well',
  'serious','new','make','making','effort','efforts','range','able',
  'various','many','also','great','good','best','way','ways','like',
  'year','years','since','part','being','through','comprehensive',
  'potential','goal','goals','strive','striving','seek','seeking',
]);

function suggestPeerStemWord(word: string): string {
  if (word.length <= 5) return word;
  const suffixes = [
    { suffix: 'nesses', minRoot: 4 }, { suffix: 'ments', minRoot: 4 },
    { suffix: 'ness', minRoot: 4 }, { suffix: 'ment', minRoot: 4 },
    { suffix: 'tion', minRoot: 3 }, { suffix: 'sion', minRoot: 3 },
    { suffix: 'ious', minRoot: 3 }, { suffix: 'eous', minRoot: 3 },
    { suffix: 'able', minRoot: 3 }, { suffix: 'ible', minRoot: 3 },
    { suffix: 'ings', minRoot: 3 }, { suffix: 'ors', minRoot: 4 },
    { suffix: 'ers', minRoot: 4 }, { suffix: 'ing', minRoot: 3 },
    { suffix: 'ive', minRoot: 3 }, { suffix: 'ous', minRoot: 3 },
  ];
  for (const { suffix, minRoot } of suffixes) {
    if (word.endsWith(suffix) && word.length - suffix.length >= minRoot) {
      return word.slice(0, word.length - suffix.length);
    }
  }
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 4) return word.slice(0, -1);
  return word;
}

function extractMissionKeywords(missionText: string): string[] {
  const words = missionText.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !SUGGEST_PEER_STOP_WORDS.has(w));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const w of words) { if (!seen.has(w)) { seen.add(w); unique.push(w); } }
  const freq = new Map<string, number>();
  for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
  const scored = unique.map((w) => ({
    word: w, score: Math.min(w.length, 12) + (freq.get(w) || 1) * 3,
  }));
  scored.sort((a, b) => b.score - a.score || a.word.localeCompare(b.word));
  return scored.map((s) => s.word).slice(0, 8);
}

function normalizeSuggestGranteeName(name: string): string {
  return name.toUpperCase().trim()
    .replace(/\s+(INC\.?|LLC|CORP\.?|GROUP|AND SUBSIDIARIES|CO\.?|ASSOCIATION|ASSOC\.?|OF AMERICA)\s*$/i, '')
    .trim();
}

const SUGGEST_GENERALIST_PATTERNS = [
  /\bUNIVERSIT/i, /\bHOSPITAL\b/i, /\bMEDICAL CENTER/i,
  /\bMEDICAL SCHOOL/i, /\bSCHOOL OF MEDICINE/i, /\bCOLLEGE\b/i,
  /\bFRED HUTCH/i, /\bCANCER (CENTER|RESEARCH)/i, /\bCHILDREN'?S\b/i,
];

// Large national nonprofits that aren't useful peers for small/mid-size nonprofits.
// These operate at massive scale ($50M+ budgets) and have broad, national missions.
const LARGE_NATIONAL_NONPROFIT_PATTERNS = [
  /\bRONALD McDONALD\b/i, /\bUNITED WAY\b/i, /\bSALVATION ARMY\b/i,
  /\bAMERICAN RED CROSS\b/i, /\bHABITAT FOR HUMANITY\b/i,
  /\bGOODWILL\b/i, /\bCATHOLIC CHARITIES\b/i, /\bFEEDING AMERICA\b/i,
  /\bBIG BROTHERS BIG SISTERS\b/i, /\bBOYS (&|AND) GIRLS CLUB/i,
  /\bSPECIAL OLYMPICS\b/i, /\bMARCH OF DIMES\b/i, /\bMAKE.A.WISH\b/i,
  /\bST\.?\s*JUDE/i, /\bSHRINERS?\b/i, /\bLIONS CLUB\b/i, /\bROTARY\b/i,
  /\bKIWANIS\b/i, /\bJUNIOR LEAGUE\b/i, /\bJUNIOR ACHIEVEMENT\b/i,
  /\bYMCA\b/i, /\bYWCA\b/i, /\bBOY SCOUTS\b/i, /\bGIRL SCOUTS\b/i,
  /\bPLANNED PARENTHOOD\b/i, /\bNATIONAL PUBLIC RADIO\b/i, /\bNPR\b/i,
  /\bPBS\b/i, /\bWGBH\b/i, /\bSMITHSONIAN\b/i,
  // Community foundations & federated charities (large grantmakers, not peers)
  /\bCOMMUNITY FOUNDATION\b/i, /\bCOMMUNITY TRUST\b/i,
  /\bJEWISH (UNITED |FEDERATION)/i, /\bUNITED JEWISH/i,
  /\bCATHOLIC COMMUNITY FOUND/i, /\bMERCY HOME\b/i,
  /\bSTART EARLY\b/i, /\bOUNSE FAMILY FOUND/i,
  // Large corporate / bank foundations & DAFs (grantmakers, not peers)
  /\bBANK OF AMERICA\b/i, /\bJPMORGAN\b/i, /\bCITIGROUP\b/i,
  /\bWELLS FARGO\b/i, /\bGOLDMAN SACHS\b/i, /\bMORGAN STANLEY\b/i,
  /\bFIDELITY CHARITABLE\b/i, /\bSCHWAB CHARITABLE\b/i,
  /\bVANGUARD CHARITABLE\b/i, /\bNATIONAL PHILANTHROPIC TRUST\b/i,
  /\bSILICON VALLEY COMMUNITY\b/i, /\bDONOR.?ADVISED\b/i,
];

// Cap how aggressively suggestPeersInternal scans foundation_grants.
// Each keyword runs a double-wildcard ilike on purpose_text — a very expensive
// query pattern — so scanning every extracted keyword × 500 rows was a major
// contributor to the overall request timing out.
const SUGGEST_PEERS_MAX_KEYWORDS = 4;
const SUGGEST_PEERS_QUERY_LIMIT = 150;

async function suggestPeersInternal(
  mission: string,
  locationServed: string,
  excludedKeywords: string[] = [],
  budgetBand: string = 'prefer_not_to_say',
): Promise<string[]> {
  const keywords = extractMissionKeywords(mission).slice(0, SUGGEST_PEERS_MAX_KEYWORDS);
  if (!keywords.length) return [];

  const { city, state } = (() => {
    const STATE_ABBREVS: Record<string, string> = {
      alabama:'AL',alaska:'AK',arizona:'AZ',arkansas:'AR',california:'CA',
      colorado:'CO',connecticut:'CT',delaware:'DE',florida:'FL',georgia:'GA',
      hawaii:'HI',idaho:'ID',illinois:'IL',indiana:'IN',iowa:'IA',kansas:'KS',
      kentucky:'KY',louisiana:'LA',maine:'ME',maryland:'MD',massachusetts:'MA',
      michigan:'MI',minnesota:'MN',mississippi:'MS',missouri:'MO',montana:'MT',
      nebraska:'NE',nevada:'NV','new hampshire':'NH','new jersey':'NJ',
      'new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND',
      ohio:'OH',oklahoma:'OK',oregon:'OR',pennsylvania:'PA','rhode island':'RI',
      'south carolina':'SC','south dakota':'SD',tennessee:'TN',texas:'TX',
      utah:'UT',vermont:'VT',virginia:'VA',washington:'WA','west virginia':'WV',
      wisconsin:'WI',wyoming:'WY','district of columbia':'DC',
    };
    const VALID_STATES = new Set(Object.values(STATE_ABBREVS));
    const parts = locationServed.split(',').map((p) => p.trim());
    let city = '', state = '';
    if (parts.length >= 2) {
      city = parts[0];
      const stateRaw = parts[parts.length - 1].replace(/\d+/g, '').trim();
      if (stateRaw.length === 2 && VALID_STATES.has(stateRaw.toUpperCase())) state = stateRaw.toUpperCase();
      else if (STATE_ABBREVS[stateRaw.toLowerCase()]) state = STATE_ABBREVS[stateRaw.toLowerCase()];
    } else if (parts.length === 1) {
      const val = parts[0].trim();
      if (val.length === 2 && VALID_STATES.has(val.toUpperCase())) state = val.toUpperCase();
      else if (STATE_ABBREVS[val.toLowerCase()]) state = STATE_ABBREVS[val.toLowerCase()];
      else city = val;
    }
    return { city, state };
  })();

  const searchTerms = keywords.map((kw) => ({ original: kw, stemmed: suggestPeerStemWord(kw) }));

  const runKeywordQuery = async (original: string, stemmed: string) => {
    const stateFilter = state ? `&grantee_state=eq.${encodeURIComponent(state)}` : '';
    const path =
      `foundation_grants?select=grantee_name,grantee_city,purpose_text,ntee_code` +
      `&purpose_text=ilike.*${encodeURIComponent(stemmed)}*` +
      `&purpose_text=not.is.null` +
      `&grant_year=gte.2019` +
      stateFilter +
      `&limit=${SUGGEST_PEERS_QUERY_LIMIT}`;
    try {
      const res = await sbFetch(path);
      const rows = await res.json() as Array<{ grantee_name: string; grantee_city: string; purpose_text: string | null; ntee_code: string | null }>;
      return { keyword: original, rows };
    } catch {
      return { keyword: original, rows: [] as Array<{ grantee_name: string; grantee_city: string; purpose_text: string | null; ntee_code: string | null }> };
    }
  };

  // Run queries in batches of 2
  const results: Array<{ keyword: string; rows: Array<{ grantee_name: string; grantee_city: string; purpose_text: string | null; ntee_code: string | null }> }> = [];
  for (let i = 0; i < searchTerms.length; i += 2) {
    const batch = searchTerms.slice(i, i + 2);
    const batchResults = await Promise.all(
      batch.map(({ original, stemmed }) => runKeywordQuery(original, stemmed)),
    );
    results.push(...batchResults);
  }

  // Aggregate – also collect purpose texts and NTEE codes per peer for exclusion filtering
  interface PeerData { count: number; matchedKeywords: Set<string>; cityMatch: boolean; displayName: string; purposeTexts: string[]; nteeCodes: Set<string> }
  const peerMap = new Map<string, PeerData>();
  for (const { keyword, rows } of results) {
    for (const row of rows) {
      const rawName = (row.grantee_name || '').trim();
      if (!rawName || rawName.length < 3 || isGranteeLabel(rawName)) continue;
      const key = normalizeSuggestGranteeName(rawName);
      if (!key || key.length < 3) continue;
      let entry = peerMap.get(key);
      if (!entry) {
        entry = { count: 0, matchedKeywords: new Set(), cityMatch: false, displayName: rawName, purposeTexts: [], nteeCodes: new Set() };
        peerMap.set(key, entry);
      }
      entry.count += 1;
      if (rawName.length > entry.displayName.length) entry.displayName = rawName;
      if (!entry.matchedKeywords.has(keyword)) entry.matchedKeywords.add(keyword);
      if (city && (row.grantee_city || '').toUpperCase().includes(city.toUpperCase())) entry.cityMatch = true;
      // Collect purpose text and NTEE codes for concept-based exclusion
      if (row.purpose_text && entry.purposeTexts.length < 10) entry.purposeTexts.push(row.purpose_text);
      if (row.ntee_code) entry.nteeCodes.add(row.ntee_code);
    }
  }

  // Score
  const scoredPeers = [...peerMap.entries()].map(([name, data]) => {
    const kwScore = data.matchedKeywords.size * 10;
    const cityBonus = data.cityMatch ? 10 : 0;
    const grantBonus = Math.min(data.count, 20);
    const isGeneralist = SUGGEST_GENERALIST_PATTERNS.some((p) => p.test(name));
    // For small/mid budgets, also exclude large national nonprofits as peers
    const isSmallBudget = budgetBand === 'under_250k' || budgetBand === '250k_1m' || budgetBand === '1m_5m' || budgetBand === 'prefer_not_to_say';
    const isLargeNational = isSmallBudget && LARGE_NATIONAL_NONPROFIT_PATTERNS.some((p) => p.test(name));
    const score = (isGeneralist || isLargeNational) ? -1 : kwScore + cityBonus + grantBonus;
    return { name: data.displayName, normKey: name, score, kwCount: data.matchedKeywords.size, count: data.count };
  });
  scoredPeers.sort((a, b) => b.score - a.score || b.count - a.count);

  // Build exclusion tokens from excluded keywords for filtering peer suggestions
  // Use expanded concept synonyms so "food insecurity" also catches "Feeding America", etc.
  const baseExclusionTokens = excludedKeywords.length
    ? tokenize(excludedKeywords.join(' '))
    : new Set<string>();
  const exclusionTokensForPeers = baseExclusionTokens.size > 0
    ? expandExclusionTokens(baseExclusionTokens)
    : new Set<string>();
  const excludedNteePrefixes = baseExclusionTokens.size > 0
    ? getExcludedNteePrefixes(baseExclusionTokens)
    : new Set<string>();

  // Deduplicate and format
  const seen = new Set<string>();
  const peers: string[] = [];
  for (const row of scoredPeers) {
    if (peers.length >= 8) break;
    if (row.kwCount < 1 || row.score < 0) continue;

    // Skip peer nonprofits matching excluded concepts via name, purpose text, or NTEE code
    if (exclusionTokensForPeers.size > 0) {
      const peerData = peerMap.get(row.normKey);

      // Check 1: Name contains any expanded exclusion token
      const peerNameTokens = tokenize(row.name);
      let nameHit = false;
      for (const pt of peerNameTokens) {
        if (exclusionTokensForPeers.has(pt)) { nameHit = true; break; }
      }
      if (nameHit) continue;

      // Check 2: NTEE code matches excluded concept area
      if (peerData && excludedNteePrefixes.size > 0) {
        let nteeMatch = false;
        for (const code of peerData.nteeCodes) {
          if (code && excludedNteePrefixes.has(code.charAt(0).toUpperCase())) {
            nteeMatch = true;
            break;
          }
        }
        if (nteeMatch) continue;
      }

      // Check 3: Purpose text of associated grants contains multiple exclusion tokens
      if (peerData && peerData.purposeTexts.length > 0) {
        const combinedPurpose = peerData.purposeTexts.slice(0, 5).join(' ');
        const purposeTokens = tokenize(combinedPurpose);
        let purposeHits = 0;
        for (const pt of purposeTokens) {
          if (exclusionTokensForPeers.has(pt)) purposeHits++;
        }
        if (purposeHits >= 2) continue; // multiple concept matches in grant purposes → skip
      }
    }
    const normKey = row.normKey.replace(/[^A-Z0-9\s]/g, '').trim();
    if (!normKey || normKey.length < 3) continue;
    let isDupe = false;
    for (const s of seen) { if (s.includes(normKey) || normKey.includes(s)) { isDupe = true; break; } }
    if (isDupe) continue;
    seen.add(normKey);
    const displayName = row.name.split(/\s+/).map((w: string) => {
      if (w.length <= 3 && w === w.toUpperCase()) return w;
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    }).join(' ');
    peers.push(displayName);
  }
  return peers;
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  const headers = corsHeaders(origin);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers });
  }

  // FM-2026-06-07-01: per-IP rate limit. This endpoint runs the
  // foundation-matching pipeline, which fans out to peer-suggestion
  // (LLM-backed when ANTHROPIC_API_KEY is set), OpenAI embeddings,
  // and ProPublica IRS-990 lookups. Each call is expensive in both
  // latency and external-API credits, so an unbounded caller could
  // burn Anthropic/OpenAI credit budgets (Denial-of-Wallet, CWE-770).
  // 30/min gives headroom for mission-tweaking and CSV import flows (one /results render
  // == one call) with headroom for a forceRefresh retry.
  const limited = await ipRateLimit(req, {
    namespace: 'match-funders',
    limit: 30,
    windowMs: 60_000,
    extraHeaders: headers,
  });
  if (!limited.allow) return limited.response!;

  // Wall-clock budget for the whole request. Checked before each expensive
  // optional stage so we never run past the Supabase edge function limit.
  const requestStartMs = Date.now();
  const requestDeadlineAt = requestStartMs + REQUEST_BUDGET_MS;
  const isOverBudget = () => Date.now() >= requestDeadlineAt;

  try {
    const body = await req.json();

    const mission = typeof body?.mission === 'string' ? body.mission.trim() : '';
    const locationServed = typeof body?.locationServed === 'string' ? body.locationServed.trim() : '';
    const keywords = normalizeKeywords(body?.keywords); // exclusion keywords
    let peerNonprofits = normalizePeerNonprofits(body?.peerNonprofits);
    const debugMode = !!body?.debug;
    const budgetBand = normalizeBudgetBand(body?.budgetBand);
    const forceRefresh = !!body?.forceRefresh;

    // Auto-suggest peers when none provided but mission is given
    let suggestedPeers: string[] = [];
    if (!peerNonprofits.length && mission) {
      suggestedPeers = await suggestPeersInternal(mission, locationServed, keywords, budgetBand);
      peerNonprofits = suggestedPeers;
    }
    const isPeerSearch = peerNonprofits.length > 0;

    if (!mission && !isPeerSearch) {
      return new Response(JSON.stringify({ error: 'mission is required' }), {
        status: 400,
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }

    if (isPeerSearch) {
      const userLocation = parseUserLocation(locationServed);

      // ── Excluded-keyword filtering for peer nonprofits ──────────────────
      // If the user specified exclusion keywords, remove peer nonprofits whose
      // name significantly overlaps with those terms BEFORE resolving them.
      // Uses expanded concept synonyms so "food insecurity" also catches
      // "Feeding America", "Greater Chicago Food Depository", etc.
      const baseExclusionTokens = keywords.length ? tokenize(keywords.join(' ')) : new Set<string>();
      const exclusionTokens = baseExclusionTokens.size > 0
        ? expandExclusionTokens(baseExclusionTokens)
        : new Set<string>();
      const excludedNtee = baseExclusionTokens.size > 0
        ? getExcludedNteePrefixes(baseExclusionTokens)
        : new Set<string>();
      if (exclusionTokens.size > 0) {
        peerNonprofits = peerNonprofits.filter((peerName) => {
          const peerTokens = tokenize(peerName);
          // With expanded synonym set, check if any peer name token matches any exclusion token
          for (const pt of peerTokens) {
            if (exclusionTokens.has(pt)) return false; // peer name contains excluded concept → remove
          }
          return true;
        });
      }

      if (!peerNonprofits.length) {
        return new Response(JSON.stringify({
          results: [],
          cached: false,
          ...(suggestedPeers.length ? { peers: suggestedPeers } : {}),
        }), {
          headers: { ...headers, 'Content-Type': 'application/json' },
        });
      }
      // ────────────────────────────────────────────────────────────────────

      // Peer lookup should return all foundations that funded the peer nonprofits,
      // independent of mission-search location constraints.
      const peerMatchLocation: UserLocation = {
        city: null,
        state: null,
        region: null,
        isNationalUS: false,
        isGlobal: false,
        hasLocationInput: false,
      };
      const peerProfiles = await resolvePeerProfiles(peerNonprofits, userLocation);

      if (!peerProfiles.length) {
        return new Response(JSON.stringify({ results: [], cached: false }), {
          headers: { ...headers, 'Content-Type': 'application/json' },
        });
      }

      const peerDebug: Record<string, unknown> = {};
      peerDebug.resolved_profiles = peerProfiles.map((p) => ({
        input: p.input,
        canonicalName: p.canonicalName,
        normalizedName: p.normalizedName,
        tokenSignature: p.tokenSignature,
        eins: p.eins,
        city: p.city,
        state: p.state,
      }));
      const { grants: matchedGrantsAll, stats: peerDbStats } = await fetchPeerGrantsFromDatabase(
        peerProfiles,
        userLocation,
        requestDeadlineAt,
        exclusionTokens.size > 0,
      );
      peerDebug.db_query_stats = peerDbStats;
      peerDebug.total_grants_fetched = matchedGrantsAll.length;

      const grantsByFoundation = new Map<string, Array<GrantRow & { matchedPeers: string[] }>>();
      const peerSetByFoundation = new Map<string, Set<string>>();

      // Helper: check if a grant matches excluded concepts via grantee name, purpose, or NTEE
      const granteeMatchesExclusion = exclusionTokens.size > 0
        ? (granteeName: string, purposeText?: string | null, nteeCode?: string | null) => {
            // Check 1: Grantee name contains any expanded exclusion token
            if (granteeName) {
              const granteeTokens = tokenize(granteeName);
              for (const gt of granteeTokens) {
                if (exclusionTokens.has(gt)) return true;
              }
            }
            // Check 2: NTEE code matches excluded concept area
            if (nteeCode && excludedNtee.size > 0) {
              if (excludedNtee.has(nteeCode.charAt(0).toUpperCase())) return true;
            }
            // Check 3: Purpose text contains significant overlap with exclusion concepts
            if (purposeText) {
              const purposeTokens = tokenize(purposeText);
              let hits = 0;
              for (const pt of purposeTokens) {
                if (exclusionTokens.has(pt)) hits++;
              }
              // For purpose text (longer text), require at least 2 matching tokens
              // to avoid false positives from incidental word overlap
              if (hits >= 2) return true;
            }
            return false;
          }
        : () => false;

      const _peerGrantDebug: Record<string, { excluded: number; noMatch: number; matched: number }> = {};
      for (const p of peerProfiles) _peerGrantDebug[p.canonicalName] = { excluded: 0, noMatch: 0, matched: 0 };
      let _excludedCount = 0;
      let _noMatchCount = 0;

      for (const grant of matchedGrantsAll) {
        // Skip grants to nonprofits matching excluded concepts (name, purpose, NTEE)
        if (granteeMatchesExclusion(grant.grantee_name || '', grant.purpose_text, grant.ntee_code)) {
          _excludedCount++;
          continue;
        }

        const matchedPeerNames = grant.grantee?.peers ?? uniqueStrings(matchedPeerNamesForGrant(grant, peerProfiles, peerMatchLocation));
        if (grant.grantee) grant.grantee.peers = matchedPeerNames;

        if (!matchedPeerNames.length) {
          _noMatchCount++;
          continue;
        }

        // NOTE: intentionally no isLikelyIndividualGrantee check here.
        // Peer-matched grants were fetched via intentional name/EIN searches and
        // validated by matchedPeerNamesForGrant. Short org names like "Sit Stay Read"
        // would otherwise be misclassified as person names and silently dropped.

        for (const pn of matchedPeerNames) {
          if (_peerGrantDebug[pn]) _peerGrantDebug[pn].matched++;
        }

        const rows = grantsByFoundation.get(grant.foundation_id) || [];
        rows.push(Object.assign(grant, { matchedPeers: matchedPeerNames }));
        grantsByFoundation.set(grant.foundation_id, rows);

        const peerSet = peerSetByFoundation.get(grant.foundation_id) || new Set<string>();
        for (const peerName of matchedPeerNames) peerSet.add(peerName);
        peerSetByFoundation.set(grant.foundation_id, peerSet);
      }
      peerDebug.grant_loop_stats = { excluded: _excludedCount, noMatch: _noMatchCount, perPeer: _peerGrantDebug };

      let foundationIds = [...grantsByFoundation.keys()];
      let locationCandidates: FunderRow[] = [];
      const syntheticFundersById = new Map<string, FunderRow>();
      const liveMatchedFoundationIds = new Set<string>();
      const baseSelect =
        'id,name,type,foundation_ein,description,focus_areas,ntee_code,city,state,' +
        'website,contact_url,programs_url,apply_url,discovered_apply_url,news_url,total_giving,asset_amount,' +
        'grant_range_min,grant_range_max,contact_name,contact_title,contact_email,next_step';
      let queryCheckRan = false;

      if (foundationIds.length < PEER_LIVE_QUERY_MIN_RESULTS && !isOverBudget()) {
        queryCheckRan = true;
        // Clamp the full-text-search deadline to whichever is sooner: its own
        // budget, or whatever we have left in the overall request budget.
        const deadlineMs = Math.min(
          Date.now() + PEER_LIVE_QUERY_TIMEOUT_MS,
          requestDeadlineAt,
        );

        // Early termination: skip full text search if DB already found >= 8 unique foundations
        const skipFullText = foundationIds.length >= 8;
        const fullTextMatches = skipFullText
          ? []
          : await fetchPeerMatchesViaFullTextSearch(
              peerProfiles,
              peerMatchLocation,
              deadlineMs,
            );
        peerDebug.full_text_match_sets = fullTextMatches.length;

        if (fullTextMatches.length) {
          const matchedEins = uniqueStrings(fullTextMatches.map((match) => match.foundationEin));
          const dbFundersByEin = new Map<string, FunderRow[]>();

          if (matchedEins.length) {
            try {
              const fundersByEinRes = await sbFetch(
                `funders?select=${baseSelect}` +
                `&foundation_ein=in.${buildInFilter(matchedEins)}` +
                `&limit=50000`,
              );
              const rows = await fundersByEinRes.json() as FunderRow[];
              for (const row of rows) {
                const ein = normalizedEin(row.foundation_ein);
                if (!ein) continue;
                const group = dbFundersByEin.get(ein) || [];
                group.push(row);
                dbFundersByEin.set(ein, group);
              }
              peerDebug.full_text_db_funder_rows = rows.length;
            } catch {
              // Continue with synthetic records when funders lookup fails.
              peerDebug.full_text_db_lookup_error = true;
            }
          }

          for (const match of fullTextMatches) {
            const candidates = dbFundersByEin.get(match.foundationEin) || [];
            const preferred = candidates.find((row) => row.type === 'foundation');
            let funder: FunderRow | undefined = preferred || candidates[0];

            if (!funder) {
              const syntheticId = `pp:${match.foundationEin}`;
              funder = syntheticFundersById.get(syntheticId);
              if (!funder) {
                funder = {
                  id: syntheticId,
                  name: (match.foundationName || `Foundation EIN ${match.foundationEin}`).trim(),
                  type: 'foundation',
                  foundation_ein: match.foundationEin,
                  description: null,
                  focus_areas: [],
                  ntee_code: null,
                  city: match.foundationCity || null,
                  state: normalizeState(match.foundationState) || match.foundationState || null,
                  website: null,
                  contact_url: null,
                  programs_url: null,
                  apply_url: null,
                  discovered_apply_url: null,
                  news_url: null,
                  total_giving: null,
                  asset_amount: null,
                  grant_range_min: null,
                  grant_range_max: null,
                  contact_name: null,
                  contact_title: null,
                  contact_email: null,
                  next_step: null,
                };
                syntheticFundersById.set(syntheticId, funder);
              }
            }

            const foundationId = funder.id;
            foundationIds.push(foundationId);
            liveMatchedFoundationIds.add(foundationId);

            for (const grant of match.grants) {
              if (granteeMatchesExclusion(grant.grantee_name || '', grant.purpose_text, grant.ntee_code)) continue;
              const matchedPeerNames = matchedPeerNamesForGrant(grant, peerProfiles, peerMatchLocation);
              if (!matchedPeerNames.length) continue;

              const rows = grantsByFoundation.get(foundationId) || [];
              rows.push({
                ...grant,
                foundation_id: foundationId,
                matchedPeers: uniqueStrings(matchedPeerNames),
              });
              grantsByFoundation.set(foundationId, rows);

              const peerSet = peerSetByFoundation.get(foundationId) || new Set<string>();
              for (const peerName of matchedPeerNames) peerSet.add(peerName);
              peerSetByFoundation.set(foundationId, peerSet);
            }
          }
        }
        peerDebug.synthetic_funder_count = syntheticFundersById.size;

        if (foundationIds.length < PEER_LIVE_QUERY_MIN_RESULTS && userLocation.hasLocationInput) {
          const suffix = (() => {
            if (userLocation.city && userLocation.state) {
              return `&state=eq.${encodeURIComponent(userLocation.state)}` +
                `&city=ilike.*${encodeURIComponent(ilikeSafeToken(userLocation.city))}*`;
            }
            if (userLocation.state) {
              return `&state=eq.${encodeURIComponent(userLocation.state)}`;
            }
            return '';
          })();

          const [nameSortedRes, givingSortedRes] = await Promise.all([
            sbFetch(
              `funders?select=${baseSelect}&type=eq.foundation${suffix}` +
              `&order=name.asc&limit=240`,
            ),
            sbFetch(
              `funders?select=${baseSelect}&type=eq.foundation${suffix}` +
              `&order=total_giving.desc.nullslast&limit=120`,
            ),
          ]);

          const nameSorted = await nameSortedRes.json() as FunderRow[];
          const givingSorted = await givingSortedRes.json() as FunderRow[];
          peerDebug.location_candidate_pool = {
            name_sorted: nameSorted.length,
            giving_sorted: givingSorted.length,
          };

          const sampleAcross = (rows: FunderRow[], max: number): FunderRow[] => {
            if (rows.length <= max) return rows;
            const sampled: FunderRow[] = [];
            for (let i = 0; i < max; i += 1) {
              const idx = Math.floor((i * rows.length) / max);
              sampled.push(rows[idx]);
            }
            return sampled;
          };

          const candidateFunders = uniqueStrings([
            ...givingSorted.slice(0, 18).map((f) => f.id),
            ...sampleAcross(nameSorted, 24).map((f) => f.id),
          ]).map((id) => givingSorted.find((f) => f.id === id) || nameSorted.find((f) => f.id === id))
            .filter((funder): funder is FunderRow => !!funder);

          locationCandidates = uniqueStrings(candidateFunders.map((f) => f.id))
            .map((id) => candidateFunders.find((f) => f.id === id))
            .filter((funder): funder is FunderRow => !!funder);
          peerDebug.location_candidates = locationCandidates.length;

          // --- PARALLEL live foundation queries (concurrency limit 6) ---
          const seenCandidateIds = new Set(foundationIds);
          const eligibleFunders = locationCandidates
            .filter((funder) => !seenCandidateIds.has(funder.id))
            .filter((funder) => !!normalizedEin(funder.foundation_ein || funder.id))
            .slice(0, PEER_LIVE_QUERY_MAX_FOUNDATIONS);

          const LIVE_CONCURRENCY = 6;
          for (let i = 0; i < eligibleFunders.length; i += LIVE_CONCURRENCY) {
            if (Date.now() > deadlineMs) break;
            const chunk = eligibleFunders.slice(i, i + LIVE_CONCURRENCY);
            const chunkResults = await Promise.all(
              chunk.map((funder) =>
                fetchLivePeerGrantsForFoundation(funder, peerProfiles, peerMatchLocation, deadlineMs)
                  .then((matches) => ({ funder, matches }))
              ),
            );

            for (const { funder, matches: liveMatches } of chunkResults) {
              if (!liveMatches.length) continue;

              seenCandidateIds.add(funder.id);
              liveMatchedFoundationIds.add(funder.id);
              foundationIds.push(funder.id);

              for (const grant of liveMatches) {
                if (granteeMatchesExclusion(grant.grantee_name || '', grant.purpose_text, grant.ntee_code)) continue;
                const matchedPeerNames = matchedPeerNamesForGrant(grant, peerProfiles, peerMatchLocation);
                if (!matchedPeerNames.length) continue;
                const rows = grantsByFoundation.get(funder.id) || [];
                rows.push({ ...grant, matchedPeers: uniqueStrings(matchedPeerNames) });
                grantsByFoundation.set(funder.id, rows);

                const peerSet = peerSetByFoundation.get(funder.id) || new Set<string>();
                for (const peerName of matchedPeerNames) peerSet.add(peerName);
                peerSetByFoundation.set(funder.id, peerSet);
              }
            }
          }
        }
      }

      foundationIds = uniqueStrings(foundationIds);
      peerDebug.foundation_ids_after_query_check = foundationIds.length;
      if (!foundationIds.length) {
        return new Response(JSON.stringify({
          results: [],
          cached: false,
          query_check_run: queryCheckRan,
          ...(suggestedPeers.length ? { peers: suggestedPeers } : {}),
          ...(debugMode ? { debug: peerDebug } : {}),
        }), {
          headers: { ...headers, 'Content-Type': 'application/json' },
        });
      }

      const fits = new Map(foundationIds.map((id) => {
        const grantCount = grantsByFoundation.get(id)?.length ?? 0;
        const peerCount = peerSetByFoundation.get(id)?.size ?? 0;
        const coverage = clamp01(peerCount / Math.max(peerProfiles.length, 1));
        const score = Number(clamp01(coverage * 0.75 + clamp01(grantCount / 8) * 0.25).toFixed(4));
        return [id, { score, peerCount, grantCount }];
      }));
      foundationIds.sort((idA, idB) => {
        const a = fits.get(idA)!;
        const b = fits.get(idB)!;
        return b.score - a.score || b.peerCount - a.peerCount || b.grantCount - a.grantCount;
      });
      const more = foundationIds.length > PEER_MAX_RESULTS;
      foundationIds = foundationIds.slice(0, PEER_MAX_RESULTS);

      // With each funder one of its parsed filings, if it has any. In few requests, as hundreds
      // take much of the computing time there is.
      const funders = await sbFetchBatched<FunderRow & { foundation_filings: unknown[] }>(
        `funders?select=id,name,type,foundation_ein,description,focus_areas,ntee_code,city,state,` +
        `website,contact_url,programs_url,apply_url,discovered_apply_url,news_url,total_giving,asset_amount,` +
        `grant_range_min,grant_range_max,contact_name,contact_title,contact_email,next_step,` +
        `foundation_filings(foundation_id)` +
        `&id=in.{{IN_FILTER}}` +
        `&foundation_filings.parse_status=eq.parsed` +
        `&foundation_filings.limit=1` +
        `&limit=50000`,
        foundationIds,
        PEER_FUNDERS_PER_REQUEST,
      );
      const parsedFoundationIds = new Set<string>();
      const funderById = new Map<string, FunderRow>();
      for (const { foundation_filings: filings, ...funder } of funders) {
        funderById.set(funder.id, funder);
        if (filings.length) parsedFoundationIds.add(funder.id);
      }
      for (const candidate of locationCandidates) {
        if (!funderById.has(candidate.id)) funderById.set(candidate.id, candidate);
      }
      for (const synthetic of syntheticFundersById.values()) {
        if (!funderById.has(synthetic.id)) funderById.set(synthetic.id, synthetic);
      }

      const granteeKey = ({ grantee, grantee_name, grantee_ein }: GrantRow) => {
        const key = grantee?.key ?? `${normalizedEin(grantee_ein) || ''}|${normalizeNameForMatch(joinPossessives(grantee_name))}`;
        if (grantee) grantee.key = key;
        return key;
      };
      const results = foundationIds
        .map((foundationId) => funderById.get(foundationId))
        .filter((funder): funder is FunderRow => !!funder)
        .filter((funder) => parsedFoundationIds.has(funder.id) || liveMatchedFoundationIds.has(funder.id))
        .map((funder) => {
          const grants = grantsByFoundation.get(funder.id) || [];
          const { score: fitScore, peerCount: peerCoverageCount } = fits.get(funder.id)!;

          const granteeBestGrant = new Map<string, GrantRow & { matchedPeers: string[] }>();
          for (const grant of grants) {
            const key = granteeKey(grant);
            const existing = granteeBestGrant.get(key);
            if (!existing) {
              granteeBestGrant.set(key, grant);
              continue;
            }
            const existingYear = existing.grant_year || 0;
            const currentYear = grant.grant_year || 0;
            const existingAmount = existing.grant_amount || 0;
            const currentAmount = grant.grant_amount || 0;
            if (
              currentYear > existingYear
              || (currentYear === existingYear && currentAmount > existingAmount)
            ) {
              granteeBestGrant.set(key, grant);
            }
          }

          const liveGrantCount = grants.filter((grant) => grant.id.startsWith('live:')).length;

          const topGrantees = [...granteeBestGrant.values()]
            .sort((a, b) => {
              if ((b.grant_year || 0) !== (a.grant_year || 0)) return (b.grant_year || 0) - (a.grant_year || 0);
              return (b.grant_amount || 0) - (a.grant_amount || 0);
            })
            .slice(0, 3)
            .map((grant) => ({
              name: grant.grantee_name,
              ein: grant.grantee_ein || null,
              year: grant.grant_year || null,
              amount: grant.grant_amount,
              match_reasons: [
                grant.matchedPeers.length > 1 ? 'Matches multiple peer nonprofits' : 'Direct peer nonprofit match',
                grant.id.startsWith('live:')
                  ? 'Verified via live 990 query check'
                  : (grant.described || grant.mission_signal_text || grant.ntee_code
                    ? 'Mission/category evidence available'
                    : 'Matched from 990 grantee history'),
              ],
            }));

          const next = deriveNextStep(funder);
          const nextStepUrl = resolveNextStepUrl(next.type, funder);
          const fitExplanationBase = `Matched ${grants.length} grant${grants.length === 1 ? '' : 's'} in the last 5 years across ${peerCoverageCount} of ${peerProfiles.length} peer nonprofit${peerProfiles.length === 1 ? '' : 's'}.`;
          const fitExplanation = liveGrantCount > 0
            ? `${fitExplanationBase} Includes live 990 query-check results.`
            : fitExplanationBase;

          return {
            ...funder,
            score: fitScore,
            fit_score: fitScore,
            reason: fitExplanation,
            fit_explanation: fitExplanation,
            limited_grant_history_data: false,
            similar_past_grantees: topGrantees,
            next_step: next.text,
            next_step_type: next.type,
            next_step_url: nextStepUrl,
            peer_match_count: grants.length,
            peer_coverage_count: peerCoverageCount,
            live_990_query_count: liveGrantCount,
          };
        })
        .filter((row) => (row.similar_past_grantees?.length || 0) > 0);

      // Enrich grantee EINs from recipient_organizations where missing
      await enrichGranteeEins(results);

      // Grant page discovery for the returned funders, after the response
      inBackground(discoverInBackground(results));

      return new Response(JSON.stringify({
        results,
        ...(more ? { more } : {}),
        cached: false,
        query_check_run: queryCheckRan,
        ...(suggestedPeers.length ? { peers: suggestedPeers } : {}),
        ...(debugMode ? { debug: peerDebug } : {}),
      }), {
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }

    const cacheKey = hashKey(mission, locationServed, keywords, budgetBand);

    if (!forceRefresh) {
      const cacheRes = await sbFetch(
        `search_cache?mission_hash=eq.${encodeURIComponent(cacheKey)}&select=results,created_at&limit=1`,
      );
      const cached = await cacheRes.json();
      if (cached?.length) {
        const age = Date.now() - new Date(cached[0].created_at).getTime();
        if (age < CACHE_TTL_MS) {
          const body = JSON.stringify({ results: cached[0].results, cached: true });
          // Grant pages found since, or by this search's discovery, for later hits
          if (Array.isArray(cached[0].results)) {
            inBackground(refreshCachedResults(cacheKey, cached[0].created_at, cached[0].results));
          }
          return new Response(body, {
            headers: { ...headers, 'Content-Type': 'application/json' },
          });
        }
      }
    }

    const fundersRes = await sbFetch(
      `funders?select=id,name,type,foundation_ein,description,focus_areas,ntee_code,city,state,` +
      `website,contact_url,programs_url,apply_url,discovered_apply_url,news_url,total_giving,asset_amount,` +
      `grant_range_min,grant_range_max,contact_name,contact_title,contact_email,next_step` +
      `&type=neq.daf` +
      `&order=total_giving.desc.nullslast&limit=${FOUNDATION_SCAN_LIMIT}`,
    );

    const funders = await fundersRes.json() as FunderRow[];

    if (!funders.length) {
      return new Response(JSON.stringify({ results: [], cached: false }), {
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }

    const userTokens = tokenize(mission);
    const exclusionTokens = tokenize(keywords.join(' '));
    const userLocation = parseUserLocation(locationServed);
    const userBudgetBandNumeric = toNumericBudgetBand(budgetBand);
    const userMaxGrantAmount = maxSingleGrantForBudgetBand(budgetBand);
    const userMissionEmbedding = await fetchMissionEmbedding(mission);

    const prelim = funders.map((funder) => {
      const funderTokens = funderCorpusTokens(funder);
      const missionScore = baselineMissionScore(userTokens, funderTokens);
      const locationScore = funderLocationBaseline(userLocation, funder.state);
      const exclusionOverlap = exclusionTokens.size ? lexicalSimilarity(exclusionTokens, funderTokens) : 0;
      const exclusionPenalty = exclusionOverlap * SCORING_WEIGHTS.excludeBaselinePenalty;
      const baseline = clamp01(
        missionScore * SCORING_WEIGHTS.baselineMission
        + locationScore * SCORING_WEIGHTS.baselineLocation
        - exclusionPenalty,
      );
      return {
        funder,
        baseline,
        exclusionOverlap,
      };
    });

    const candidateFunders = prelim
      .sort((a, b) => {
        if (b.baseline !== a.baseline) return b.baseline - a.baseline;
        const givingA = a.funder.total_giving || 0;
        const givingB = b.funder.total_giving || 0;
        return givingB - givingA;
      })
      .slice(0, CANDIDATE_LIMIT);

    const candidateIds = candidateFunders.map((f) => f.funder.id);

    const grantsByFoundation = new Map<string, GrantRow[]>();
    const featuresByFoundation = new Map<string, HistoryFeatureRow>();
    const foundationsWithParsedFilings = new Set<string>();

    if (candidateIds.length) {
      const selectColumns = userMissionEmbedding
        ? 'id,foundation_id,grant_year,grant_amount,grantee_name,grantee_ein,grantee_city,grantee_state,grantee_country,purpose_text,ntee_code,mission_signal_text,grantee_budget_band,mission_embedding'
        : 'id,foundation_id,grant_year,grant_amount,grantee_name,grantee_ein,grantee_city,grantee_state,grantee_country,purpose_text,ntee_code,mission_signal_text,grantee_budget_band';

      const [grants, features, filings] = await Promise.all([
        sbFetchBatched<GrantRow>(
          `foundation_grants?select=${selectColumns}` +
          `&foundation_id=in.{{IN_FILTER}}` +
          `&grant_year=gte.${MIN_GRANT_YEAR}` +
          `&order=grant_year.desc,grant_amount.desc` +
          `&limit=50000`,
          candidateIds,
        ),
        sbFetchBatched<HistoryFeatureRow>(
          `foundation_history_features?select=foundation_id,grants_last_5y_count,data_completeness_score,median_grantee_budget_band` +
          `&foundation_id=in.{{IN_FILTER}}`,
          candidateIds,
        ),
        sbFetchBatched<FilingRow>(
          `foundation_filings?select=foundation_id` +
          `&foundation_id=in.{{IN_FILTER}}` +
          `&parse_status=eq.parsed` +
          `&limit=50000`,
          candidateIds,
        ),
      ]);

      for (const row of grants) {
        const arr = grantsByFoundation.get(row.foundation_id) || [];
        arr.push(row);
        grantsByFoundation.set(row.foundation_id, arr);
      }

      for (const feature of features) {
        featuresByFoundation.set(feature.foundation_id, feature);
      }

      for (const filing of filings) {
        foundationsWithParsedFilings.add(filing.foundation_id);
      }

      const foundationsNeedingFallbackHistory = candidateIds.filter((foundationId) => {
        const recentCount = (grantsByFoundation.get(foundationId) || [])
          .filter((grant) =>
            isEligibleOrganizationGrant(grant)
            && grantMatchesCityRequirement(userLocation, grant.grantee_city, grant.grantee_state)
            && grantPassesUserCap(grant, userMaxGrantAmount),
          )
          .length;
        return recentCount < 3;
      });

      if (foundationsNeedingFallbackHistory.length) {
        const fallbackInFilter = buildInFilter(foundationsNeedingFallbackHistory);
        const fallbackRes = await sbFetch(
          `foundation_grants?select=${selectColumns}` +
          `&foundation_id=in.${fallbackInFilter}` +
          `&grant_year=lt.${MIN_GRANT_YEAR}` +
          `&order=grant_year.desc,grant_amount.desc` +
          `&limit=50000`,
        );
        const fallbackGrants = await fallbackRes.json() as GrantRow[];
        for (const row of fallbackGrants) {
          const arr = grantsByFoundation.get(row.foundation_id) || [];
          if (!arr.some((existing) => existing.id === row.id)) {
            arr.push(row);
          }
          grantsByFoundation.set(row.foundation_id, arr);
        }
      }
    }

    const results = candidateFunders
      .map(({ funder, baseline, exclusionOverlap: baselineExclusionOverlap }) => {
        const grants = grantsByFoundation.get(funder.id) || [];
        const feature = featuresByFoundation.get(funder.id);

        const eligibleGrants = grants.filter((grant) =>
          isEligibleOrganizationGrant(grant)
          && grantMatchesCityRequirement(userLocation, grant.grantee_city, grant.grantee_state),
        );

        const scoredGrantsAll: ScoredGrant[] = eligibleGrants.map((grant) => {
          const textSignal = missionSignalText(grant);
          const textTokens = tokenize(textSignal);
          const lexical = lexicalSimilarity(userTokens, textTokens);
          const exclusionOverlap = exclusionTokens.size ? lexicalSimilarity(exclusionTokens, textTokens) : 0;

          const grantEmbedding = parseVector(grant.mission_embedding);
          const embeddingSimilarity = userMissionEmbedding && grantEmbedding
            ? cosineSimilarity(userMissionEmbedding, grantEmbedding)
            : null;

          const missionScore = embeddingSimilarity ?? (lexical > 0 ? lexical : 0.12);
          const locScore = locationSimilarity(userLocation, grant.grantee_city, grant.grantee_state, grant.grantee_country);
          const sizeScore = sizeSimilarity(userBudgetBandNumeric, grant.grantee_budget_band);

          const recencyYears = Math.max(0, new Date().getUTCFullYear() - (grant.grant_year || MIN_GRANT_YEAR));
          const recencyMultiplier = Math.max(
            SCORING_WEIGHTS.recencyFloor,
            1 - recencyYears * SCORING_WEIGHTS.recencySlope,
          );

          const score = clamp01(
            (
              missionScore * SCORING_WEIGHTS.grantMission
              + locScore * SCORING_WEIGHTS.grantLocation
              + sizeScore * SCORING_WEIGHTS.grantSize
            ) * recencyMultiplier
            - exclusionOverlap * SCORING_WEIGHTS.excludeGrantPenalty,
          );

          return {
            grant,
            score,
            missionScore,
            locationScore: locScore,
            sizeScore,
            exclusionOverlap,
          };
        }).sort((a, b) => b.score - a.score);

        const capQualifiedScoredGrants = userMaxGrantAmount
          ? scoredGrantsAll.filter((row) => grantPassesUserCap(row.grant, userMaxGrantAmount))
          : scoredGrantsAll;
        const scoredGrantsForScoring = capQualifiedScoredGrants.length
          ? capQualifiedScoredGrants
          : scoredGrantsAll;
        const topGrantsForDisplay = userMaxGrantAmount
          ? capQualifiedScoredGrants.slice(0, 3)
          : scoredGrantsForScoring.slice(0, 3);
        const topForAverage = scoredGrantsForScoring.slice(0, SCORING_WEIGHTS.topGrantAverageN);
        const historyScore = topForAverage.length
          ? topForAverage.reduce((sum, row) => sum + row.score, 0) / topForAverage.length
          : 0;

        const grantsWithBand = scoredGrantsForScoring.filter((g) => Number.isInteger(g.grant.grantee_budget_band));
        const oversizedCount = grantsWithBand.filter((g) =>
          userBudgetBandNumeric
          && g.grant.grantee_budget_band
          && g.grant.grantee_budget_band >= userBudgetBandNumeric + 2,
        ).length;

        const oversizedRate = grantsWithBand.length ? oversizedCount / grantsWithBand.length : 0;
        let sizePenalty = userBudgetBandNumeric
          ? oversizedRate * SCORING_WEIGHTS.sizePenaltyMultiplier
          : 0;

        if (userBudgetBandNumeric && feature?.median_grantee_budget_band && feature.median_grantee_budget_band >= userBudgetBandNumeric + 2) {
          sizePenalty += SCORING_WEIGHTS.medianBandPenalty;
        }

        if (userMaxGrantAmount) {
          const capQualifiedRatio = scoredGrantsAll.length
            ? capQualifiedScoredGrants.length / scoredGrantsAll.length
            : 0;
          if (capQualifiedScoredGrants.length === 0) {
            sizePenalty += SCORING_WEIGHTS.noBudgetFitPenalty;
          } else if (capQualifiedRatio < 0.2) {
            sizePenalty += SCORING_WEIGHTS.lowBudgetFitPenalty;
          }
        }

        const exclusionHistoryOverlap = topForAverage.length
          ? topForAverage.reduce((sum, row) => sum + row.exclusionOverlap, 0) / topForAverage.length
          : baselineExclusionOverlap;
        sizePenalty += exclusionHistoryOverlap * SCORING_WEIGHTS.excludeHistoryPenalty;

        const dataCompleteness = typeof feature?.data_completeness_score === 'number'
          ? clamp01(feature.data_completeness_score)
          : clamp01(Math.min(scoredGrantsForScoring.length / 8, 1) * 0.8);

        const historyCoverage = clamp01(scoredGrantsForScoring.length / 12);
        const historyWeightRaw =
          SCORING_WEIGHTS.historyWeightMin
          + historyCoverage * SCORING_WEIGHTS.historyCoverageBoost;

        const hasMinimumGrantHistory = topGrantsForDisplay.length >= SCORING_WEIGHTS.limitedDataMinGrants;
        const limitedGrantHistoryData =
          !hasMinimumGrantHistory
          || dataCompleteness < SCORING_WEIGHTS.limitedDataMinCompleteness;

        const historyWeight = limitedGrantHistoryData
          ? Math.min(historyWeightRaw, SCORING_WEIGHTS.historyWeightMaxLimited)
          : Math.min(historyWeightRaw, SCORING_WEIGHTS.historyWeightMax);

        let fitScore = clamp01(
          baseline * (1 - historyWeight)
          + historyScore * historyWeight
          + dataCompleteness * SCORING_WEIGHTS.dataCompletenessBonus
          - sizePenalty,
        );

        if (!scoredGrantsForScoring.length) {
          fitScore = clamp01(baseline * SCORING_WEIGHTS.fallbackBaselineMultiplier);
        }

        const similaritySummary = topGrantsForDisplay.map((row) => ({
          name: row.grant.grantee_name,
          ein: row.grant.grantee_ein || null,
          year: row.grant.grant_year || null,
          amount: row.grant.grant_amount,
          match_reasons: grantMatchReasons(row, userLocation, userBudgetBandNumeric, userMaxGrantAmount),
        }));

        const factorLines: string[] = [];

        if (userMaxGrantAmount && topGrantsForDisplay.length >= 3) {
          factorLines.push(`Includes similar grants at or below ${formatUsd(userMaxGrantAmount)} (<=10% of your budget).`);
        } else if (userMaxGrantAmount && capQualifiedScoredGrants.length === 0) {
          factorLines.push(`No similar grants at or below ${formatUsd(userMaxGrantAmount)} (<=10% budget target); this funder was downweighted.`);
        }

        if (keywords.length && exclusionHistoryOverlap >= 0.2) {
          factorLines.push(`Downweighted for overlap with excluded terms: ${keywords.slice(0, 3).join(', ')}.`);
        }

        if (historyScore >= 0.72 && topGrantsForDisplay.length > 0) {
          factorLines.push(`Strong overlap with recent grantees like ${topGrantsForDisplay[0].grant.grantee_name}.`);
        } else if (historyScore >= 0.56 && topGrantsForDisplay.length > 0) {
          factorLines.push('Moderate overlap with prior grantees in the last 5 years.');
        }

        if (userBudgetBandNumeric && sizePenalty <= 0.05 && grantsWithBand.length > 0) {
          factorLines.push('Historical grantee sizes align with your selected budget band.');
        } else if (userBudgetBandNumeric && sizePenalty >= 0.14) {
          factorLines.push('Past grantees skew larger than your selected budget band.');
        }

        const bestLocationScore = topGrantsForDisplay.length
          ? Math.max(...topGrantsForDisplay.map((g) => g.locationScore))
          : funderLocationBaseline(userLocation, funder.state);

        if (bestLocationScore >= 0.9) {
          factorLines.push('Geographic priorities strongly overlap with your service area.');
        } else if (bestLocationScore >= 0.68) {
          factorLines.push('Some geographic overlap with your service area.');
        }

        if (limitedGrantHistoryData) {
          factorLines.push('Limited grant history data; ranking relies more on mission and location alignment.');
        }

        const fitExplanation = uniqueStrings(factorLines).slice(0, 2).join(' ')
          || 'Mission and focus-area alignment drove this ranking.';

        const next = deriveNextStep(funder);
        const nextStepUrl = resolveNextStepUrl(next.type, funder);

        return {
          ...funder,
          score: Number(fitScore.toFixed(4)),
          fit_score: Number(fitScore.toFixed(4)),
          reason: fitExplanation,
          fit_explanation: fitExplanation,
          limited_grant_history_data: limitedGrantHistoryData,
          similar_past_grantees: similaritySummary,
          next_step: next.text,
          next_step_type: next.type,
          next_step_url: nextStepUrl,
        };
      })
      .filter((row) => {
        // Foundations with rich grant history data: require at least 1 similar grantee
        if (foundationsWithParsedFilings.has(row.id)) {
          return (row.similar_past_grantees?.length || 0) >= 1;
        }
        // Foundations without parsed filings: allow if fit_score is strong enough
        // (relies on baseline mission + location alignment)
        return (row.fit_score || 0) >= 0.25;
      })
      .sort((a, b) => {
        if ((b.fit_score || 0) !== (a.fit_score || 0)) {
          return (b.fit_score || 0) - (a.fit_score || 0);
        }
        return (b.total_giving || 0) - (a.total_giving || 0);
      })
      .filter((row) => (row.fit_score || 0) >= MIN_RESULT_FIT_SCORE);

    // Enrich grantee EINs from recipient_organizations where missing
    await enrichGranteeEins(results);

    const cachedAt = new Date().toISOString();
    await sbFetch('search_cache?on_conflict=mission_hash', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        mission_hash: cacheKey,
        mission_text: mission,
        results,
        created_at: cachedAt,
      }),
    });

    // Grant page discovery for the returned funders, after the response; hits
    // also update the results cached above, unless a newer search replaced them
    inBackground(refreshCachedResults(cacheKey, cachedAt, results, { justBuilt: true }));

    return new Response(JSON.stringify({ results, cached: false }), {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  } catch (err: unknown) {
    console.error('match-funders error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
});
