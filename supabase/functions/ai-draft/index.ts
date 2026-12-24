import { sanitiseError } from '../_shared/errors.ts';
import { ipRateLimit } from "../_shared/rate_limit.ts";
// Phase 4: AI-assisted grant proposal draft generation
// MIGRATED TO LOCAL JWT AUTH: Uses auth.ts (local JWT decode + service-role client)
// Enhanced: reference doc style matching, web research
import { authFromRequest, adminClient } from "../_shared/auth.ts";
import { uploadText } from "../_shared/upload_text.ts";

import { CLAUDE_REQUEST, claudeHeaders, textFromMessage } from "../_shared/claude.ts";
import { performResearch } from "../_shared/research.ts";
import { fieldsInWords, profileFacts } from "../_shared/draft_rules.ts";
import { placesInWords } from "../_shared/places.ts";
import { isReferenceDocPath } from "../_shared/reference_doc_path.ts";
import { einDigits, einVariants } from "../_shared/ein.ts";
import { buildDraftPrompt } from "./prompt.ts";

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';
const TAVILY_API_KEY = Deno.env.get('TAVILY_API_KEY') || '';

import { corsHeaders as _corsHeaders } from "../_shared/cors.ts";

const CORS_OPTS = { methods: "POST, OPTIONS" } as const;
function CORS(req: Request | null = null): Record<string, string> {
  return _corsHeaders(req?.headers.get("origin") ?? null, CORS_OPTS);
}

function json(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS(req), 'Content-Type': 'application/json' } });
}

// Most uploaded files read for one draft; each is parsed in full in memory.
const MAX_FILES_READ = 3;
// Most reference documents in the prompt, and most characters of each.
const MAX_DOCS = 4;
const MAX_DOC_CHARS = 12_000;
// The platform ends a request that has sent nothing for 150 seconds.
const RESEARCH_MS = 25_000;
const DRAFT_MS = 105_000;

const dollars = (n: unknown) => (Number(n) > 0 ? `$${Number(n).toLocaleString('en-US')}` : '');

// Text of an uploaded file in storage, or '' when it can't be read
async function extractFileText(supabase: any, storagePath: string): Promise<string> {
  try {
    const { data, error } = await supabase.storage
      .from('grant-uploads')
      .download(storagePath);
    if (error || !data) return '';
    return await uploadText(data, storagePath, 10);
  } catch (err) {
    // The draft goes ahead without this doc
    console.error('[ai-draft] text extraction failed:', err);
    return '';
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS(req) });

  // Per-IP rate limit (FM-2026-06-10-03): authenticated denial-of-wallet
  // protection for the ai-draft endpoint.
  const _ipLimit = await ipRateLimit(req, {
    namespace: 'ai-draft',
    limit: 10,
  });
  if (!_ipLimit.allow && _ipLimit.response) return _ipLimit.response;
  if (req.method !== 'POST') return json(req, { error: 'Method not allowed' }, 405);

  // Says the grant's draft is no longer being written, when it ends without a new one
  let stopWriting = async () => {};
  try {
    const { userId } = await authFromRequest(req);
    const supabase = adminClient();

    const {
      grant_id,
      project_id,
      prompt,
      section,
      reference_doc_ids = [],
    } = await req.json();

    // ── Gather context ────────────────────────────────────────────────────

    // Load grant, project, and user profile in parallel.
    // SECURITY: each query is scoped to the authenticated user's own rows.
    // Without the user_id filter the service-role client would bypass RLS and
    // allow cross-tenant disclosure of grants/projects via the returned draft
    // (BOLA / IDOR — OWASP API1:2023, CWE-639). Reference docs are also
    // restricted to the caller's own knowledge-base rows below.
    const [grantInfo, project, userProfile] = await Promise.all([
      grant_id
        ? supabase
            .from('tracked_grants')
            .select('*')
            .eq('id', grant_id)
            .eq('user_id', userId)
            .single()
        : Promise.resolve({ data: null, error: null }),
      project_id
        ? supabase
            .from('projects')
            .select('*')
            .eq('id', project_id)
            .eq('user_id', userId)
            .single()
        : Promise.resolve({ data: null, error: null }),
      supabase.from('user_profiles').select('*').eq('id', userId).single(),
    ]);

    if ((grantInfo.error && grant_id) || (project.error && project_id) || userProfile.error) {
      // Generic message — do not echo Postgres error strings to the client.
      return json(req, { error: 'Could not load required data' }, 400);
    }

    // A page opened meanwhile waits for this draft instead of showing the one before it
    const keep = Boolean(grant_id && !section);
    if (keep) {
      const { error: markError } = await supabase
        .from('tracked_grant_drafts')
        .upsert({ tracked_grant_id: grant_id, user_id: userId, writing_since: new Date().toISOString() });
      if (markError) console.error('[ai-draft] draft not marked as being written:', markError.message);
      stopWriting = async () => {
        const { error } = await supabase.from('tracked_grant_drafts').update({ writing_since: null }).eq('tracked_grant_id', grant_id);
        if (error) console.error('[ai-draft] draft still marked as being written:', error.message);
      };
    }

    // ── Load reference documents ──────────────────────────────────────────

    const referenceDocs: Array<{ title: string; text: string }> = [];
    if (reference_doc_ids.length > 0) {
      const { data: refDocs, error: refDocsError } = await supabase
        .from('application_knowledge_base')
        .select('title, content, storage_path, source_type')
        .in('id', reference_doc_ids)
        // SECURITY: restrict reference documents to those owned by the caller.
        .eq('user_id', userId)
        // The newest get the files read and the room in the prompt
        .order('created_at', { ascending: false });
      if (refDocsError) console.error('[ai-draft] reference document lookup failed:', refDocsError.message);

      // SECURITY: storage_path is user-writable, and the downloads below run as
      // the service role, which bypasses storage RLS. Read a file only when its
      // path has the upload shape in the caller's folder, and storage records
      // the caller as its owner, as grant-writer checks.
      const candidatePaths = (refDocs || [])
        .map((doc: any) => doc.storage_path)
        .filter((p: unknown): p is string => isReferenceDocPath(p, userId));
      let ownedPaths = new Set<string>();
      if (candidatePaths.length > 0) {
        const { data: objs, error: objErr } = await supabase.rpc('owned_grant_uploads', {
          p_user_id: userId,
          p_names: candidatePaths,
        });
        // Without the lookup no file is read; the draft goes ahead without them
        if (objErr) console.error('[ai-draft] storage ownership lookup failed:', objErr.message);
        ownedPaths = new Set((objs || []).map((o: any) => o.name));
      }

      let filesRead = 0;
      for (const doc of refDocs || []) {
        let text = doc.content || '';
        // If there's a storage file and content is just a placeholder, try to extract
        if (filesRead < MAX_FILES_READ && ownedPaths.has(doc.storage_path) && text.startsWith('[Uploaded file:')) {
          filesRead++;
          const extracted = await extractFileText(supabase, doc.storage_path);
          if (extracted) text = extracted;
        }
        // An upload that wasn't read has nothing to learn from
        if (text && !text.startsWith('[Uploaded file:')) referenceDocs.push({ title: doc.title, text });
      }
    }

    // ── FM-IC-AI-002: outcome-weighted past-application context ─────────
    //
    // Consolidates two retrieval strategies for the Instrumentl-parity
    // 'AI learns from past successful applications' gap:
    //
    //   • application_knowledge_base entries (user-uploaded prior proposals)
    //     joined to tracked_grants → terminal pipeline status. Each chunk
    //     is tagged inline with its outcome so the model can apply heavier
    //     weight to winners explicitly, and is instructed NOT to mimic
    //     losses.
    //   • grant_drafts whose funder_ein matches a tracked grant the user
    //     marked 'awarded'. These are FunderMatch's own previously-generated
    //     drafts that produced a win for the same funder — the strongest
    //     possible exemplar for voice, structure, and evidence cadence.
    //
    // The response payload exposes learning_signals { prior_wins,
    // prior_wins_total_awarded, weighted_by_wins, winning_kb_entries,
    // winning_drafts_in_context } so the UI can surface provenance.

    // Resolve awarded / rejected pipeline_statuses once.
    const { data: pipelineStatuses } = await supabase
      .from('pipeline_statuses')
      .select('id, slug, is_terminal');
    const awardedStatusIds: string[] = [];
    const rejectedStatusIds: string[] = [];
    for (const p of (pipelineStatuses || []) as Array<{ id: string; slug: string | null; is_terminal: boolean | null }>) {
      const slug = (p.slug || '').toLowerCase();
      if (!p.is_terminal) continue;
      if (slug === 'awarded' || slug === 'won' || slug === 'funded') awardedStatusIds.push(p.id);
      else if (slug === 'rejected' || slug === 'declined' || slug === 'lost') rejectedStatusIds.push(p.id);
    }

    // ── Slice 1: awarded grants summary + winning grant_drafts ───────────
    let winSummary = { count: 0, total_awarded: 0 };
    let winningDraftsContext = '';
    let winningDraftCount = 0;
    if (awardedStatusIds.length > 0) {
      const { data: wonGrants } = await supabase
        .from('tracked_grants')
        .select('id, funder_name, funder_ein, grant_title, awarded_amount, awarded_date')
        .eq('user_id', userId)
        .in('status_id', awardedStatusIds)
        .order('awarded_date', { ascending: false, nullsFirst: false })
        .limit(10);
      winSummary = {
        count: (wonGrants || []).length,
        total_awarded: (wonGrants || []).reduce(
          (s: number, g: any) => s + Number(g.awarded_amount || 0), 0,
        ),
      };
      const wonFunderEins = (wonGrants || [])
        .map((g: any) => g.funder_ein).filter(Boolean);
      if (wonFunderEins.length > 0) {
        const { data: drafts } = await supabase
          .from('grant_drafts')
          .select('title, content, funder_name, updated_at')
          .eq('user_id', userId)
          .in('funder_ein', wonFunderEins)
          .order('updated_at', { ascending: false })
          .limit(3);
        winningDraftCount = (drafts || []).length;
        winningDraftsContext = (drafts || []).map((d: any) =>
          `--- [PRIOR WINNING DRAFT — emulate structure, tone, and framing] "${d.title || 'Proposal'}" to ${d.funder_name} ---\n${(d.content || '').substring(0, 2500)}`
        ).join('\n\n');
      }
    }

    // ── Slice 2: KB entries, outcome-resolved and outcome-labelled ───────
    const { data: kbEntriesRaw } = await supabase
      .from('application_knowledge_base')
      .select('title, content, tracked_grant_id, created_at')
      .eq('user_id', userId)
      .neq('source_type', 'reference_doc')
      .order('created_at', { ascending: false })
      .limit(12);

    type WeightedKB = {
      title: string;
      content: string;
      outcome: 'won' | 'lost' | 'other' | 'unknown';
      grantId: string | null;
    };

    const grantIdSet = new Set<string>();
    for (const e of (kbEntriesRaw || []) as any[]) {
      if (typeof e.tracked_grant_id === 'string' && e.tracked_grant_id.length > 0) {
        grantIdSet.add(e.tracked_grant_id);
      }
    }
    const grantIds = Array.from(grantIdSet);

    const outcomeByGrant: Record<string, 'won' | 'lost' | 'other'> = {};
    if (grantIds.length > 0) {
      const { data: trackedGrantRows } = await supabase
        .from('tracked_grants')
        .select('id, status_id')
        .in('id', grantIds)
        .eq('user_id', userId);
      for (const row of (trackedGrantRows || []) as any[]) {
        if (awardedStatusIds.includes(row.status_id)) outcomeByGrant[row.id] = 'won';
        else if (rejectedStatusIds.includes(row.status_id)) outcomeByGrant[row.id] = 'lost';
        else outcomeByGrant[row.id] = 'other';
      }
    }

    const weighted: WeightedKB[] = [];
    for (const e of (kbEntriesRaw || []) as any[]) {
      const gid = e.tracked_grant_id ?? null;
      const outcome: WeightedKB['outcome'] = gid && outcomeByGrant[gid] ? outcomeByGrant[gid] : 'unknown';
      weighted.push({ title: e.title, content: e.content ?? '', outcome, grantId: gid });
    }

    const wins = weighted.filter((w) => w.outcome === 'won');
    const unknowns = weighted.filter((w) => w.outcome === 'unknown' || w.outcome === 'other');
    const losses = weighted.filter((w) => w.outcome === 'lost');

    // Up to 3 winners + 1 neutral + 1 reference loss, clearly labelled.
    const selectedKB = [
      ...wins.slice(0, 3),
      ...unknowns.slice(0, 1),
      ...losses.slice(0, 1),
    ];

    const outcomeLabel = (o: WeightedKB['outcome']): string => {
      if (o === 'won') return 'PRIOR WINNING PROPOSAL — emulate tone, structure, evidence patterns';
      if (o === 'lost') return 'PRIOR REJECTED PROPOSAL — reference for what NOT to repeat (avoid mimicking)';
      if (o === 'other') return 'PRIOR PROPOSAL (closed, non-award outcome) — context only';
      return 'PRIOR PROPOSAL (outcome unknown) — light context only';
    };

    const kbContext = selectedKB.map((s) =>
      `--- [${outcomeLabel(s.outcome)}] ${s.title} ---\n${(s.content || '').substring(0, 1500)}`
    ).join('\n\n');

    const referenceDocsUsed = referenceDocs.slice(0, MAX_DOCS);
    const referenceDocContent = referenceDocsUsed
      .map((doc) => `--- Reference: ${doc.title} ---\n${doc.text.substring(0, MAX_DOC_CHARS)}`)
      .join('\n\n');

    // Combined win provenance (used by both system prompt and response payload).
    const totalWinExemplars = wins.length + winningDraftCount;
    const winContextSummary = totalWinExemplars > 0
      ? `You have ${winSummary.count} prior FUNDED grant(s) (total $${winSummary.total_awarded.toLocaleString()}). The context below includes ${wins.length} winning KB excerpt(s) and ${winningDraftCount} prior winning draft(s) for the same funders. Mirror their voice, framing of need, and evidence cadence; weight these above generic best practices.`
      : 'No prior won proposals are on file. Lean on best-practice grant writing fundamentals.';

    // ── What the draft can use ────────────────────────────────────────────

    const grant = grantInfo.data;
    const proj = project.data;
    // funder_ein holds the funder's EIN, or its id when it has none
    const funderRow = (column: string, values: string[]) => supabase
      .from('funders')
      .select('description, focus_areas, city, state, total_giving, grant_range_min, grant_range_max')
      .in(column, values)
      .limit(1)
      .maybeSingle();
    let funder: any = null;
    if (grant?.funder_ein) {
      const digits = einDigits(grant.funder_ein);
      const byEin = digits ? await funderRow('foundation_ein', einVariants(digits)) : { data: null, error: null };
      const found = byEin.data ? byEin : await funderRow('id', [grant.funder_ein]);
      if (byEin.error || found.error) console.error('[ai-draft] funder lookup failed:', (byEin.error || found.error)?.message);
      funder = found.data;
    }

    const organization = profileFacts(userProfile.data);
    const projectPlaces = placesInWords(proj?.location_scope);
    const range = (min: unknown, max: unknown) =>
      [dollars(min) && `from ${dollars(min)}`, dollars(max) && `up to ${dollars(max)}`].filter(Boolean).join(' ');

    const researched = performResearch(
      proj?.description || grant?.grant_title || organization.get('Mission') || proj?.name || '',
      projectPlaces || organization.get('Area served') || organization.get('Based in') || '',
      '',
      TAVILY_API_KEY || undefined,
      ANTHROPIC_API_KEY,
    );
    let researchTimer: ReturnType<typeof setTimeout> | undefined;
    const research = await Promise.race([
      researched,
      new Promise<null>((resolve) => { researchTimer = setTimeout(() => resolve(null), RESEARCH_MS); }),
    ]);
    clearTimeout(researchTimer);
    if (!research) console.warn('[ai-draft] research took too long; drafting without it');

    const { system, userMessage } = buildDraftPrompt({
      organization,
      project: new Map([
        ['Project', proj?.name || ''],
        ['Description', proj?.description || ''],
        ['Location', projectPlaces],
        ['Fields of work', fieldsInWords(proj?.fields_of_work)],
        ['Keywords', (proj?.keywords || []).join(', ')],
        // Not the project's budget: the size of grant the user is searching for
        ['Size of grant sought', range(proj?.budget_min, proj?.budget_max)],
      ]),
      grant: new Map([
        ['Funder', grant?.funder_name || ''],
        ['Grant', grant?.grant_title || ''],
        ['Amount requested', dollars(grant?.amount)],
        ['Application deadline', grant?.deadline || ''],
        // The user's notes on the grant stay out: they are private, and this goes to the funder
        ['About the funder', funder?.description || ''],
        ['Funder focus areas', (funder?.focus_areas || []).join(', ')],
        ['Funder location', [funder?.city, funder?.state].filter(Boolean).join(', ')],
        ['Funder grant range', range(funder?.grant_range_min, funder?.grant_range_max)],
        ['Funder annual giving', dollars(funder?.total_giving)],
      ]),
      research,
      referenceDocs: referenceDocContent,
      winningDrafts: winningDraftsContext,
      knowledgeBase: kbContext,
      winSummary: winContextSummary,
      request: [prompt, section && `Write only this section: ${section}`].filter(Boolean).join('\n'),
    });

    // ── Write the draft ───────────────────────────────────────────────────

    let draft = '';
    try {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: claudeHeaders(ANTHROPIC_API_KEY),
        body: JSON.stringify({
          ...CLAUDE_REQUEST,
          max_tokens: 16000,
          system,
          messages: [{ role: 'user', content: userMessage }],
        }),
        signal: AbortSignal.timeout(DRAFT_MS),
      });
      if (!response.ok) throw new Error(`Claude API ${response.status}: ${await response.text()}`);
      draft = textFromMessage(await response.json()).trim();
    } catch (err) {
      console.error('[ai-draft] generation failed:', err);
    }
    // No template in its place: a draft with blanks reads as a finished answer
    if (!draft) {
      await stopWriting();
      return json(req, { error: 'The AI could not write this draft. Please try again.' }, 502);
    }

    // Figures the model recalled, since the web search found too little
    const unverified = Boolean(research?.fallbackUsed && research.statistics.length > 0);

    // Kept with the grant, in place of the draft before it, so it is there even if the page was closed
    let saved = false;
    if (keep) {
      const { error: saveError } = await supabase
        .from('tracked_grant_drafts')
        .upsert({
          tracked_grant_id: grant_id,
          user_id: userId,
          content: draft,
          unverified_statistics: unverified,
          writing_since: null,
          created_at: new Date().toISOString(),
        });
      if (saveError) {
        console.error('[ai-draft] draft not saved:', saveError.message);
        await stopWriting();
      }
      saved = !saveError;
    }

    return json(req, {
      draft,
      saved,
      unverified_statistics: unverified,
      reference_docs_used: referenceDocsUsed.length,
      reference_docs_unused: reference_doc_ids.length - referenceDocsUsed.length,
      learning_signals: {
        prior_wins: winSummary.count,
        prior_wins_total_awarded: winSummary.total_awarded,
        weighted_by_wins: totalWinExemplars > 0,
        winning_kb_entries: wins.length,
        winning_drafts_in_context: winningDraftCount,
        rejected_references_in_context: Math.min(losses.length, 1),
      },
    });
  } catch (err: any) {
    await stopWriting();
    const status = err.message?.includes('Unauthorized') || err.message?.includes('JWT') ? 401 : 500;
    // FM-2026-05-22-01: only leak the message on auth-classified statuses.
    if (status === 401) return json(req, { error: err.message }, status);
    return json(req, { error: sanitiseError(err, 'Internal server error') }, status);
  }
});
