import { corsHeaders, preflightResponse } from '../_shared/cors.ts';
import { sanitiseError } from '../_shared/errors.ts';
import { authFromRequest, statusForAuthError } from '../_shared/auth.ts';
import { ipRateLimit } from '../_shared/rate_limit.ts';
import { formatEin } from '../_shared/ein.ts';

/**
 * lookup-funder-website — On-demand website lookup for a single funder.
 *
 * Called from:
 *  - FunderDetail page (frontend, with user JWT)
 *  - tracked-grants fire-and-forget (service role)
 *
 * POST body: { "funder_ein": "123456789" }
 * Response:  { "url": "https://...", "confidence": "high", "source": "claude" }
 *         or { "url": null, "confidence": "none" }
 * A lookup that fails returns 500 and is not recorded, so it can run again.
 *
 * verify_jwt = true (Supabase gateway), plus authFromRequest() defence-in-depth
 * decodes the JWT locally and rejects anonymous tokens.
 * Per-IP rate limit added 2026-06-10 (FM-2026-06-10-02).
 */

const SUPABASE_URL  = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';

/* ─── Supabase REST helpers ─── */

async function restQuery(table: string, params: string): Promise<unknown[]> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${params}`, {
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`REST ${table} [${res.status}]: ${body.slice(0, 300)}`);
  }
  return res.json() as Promise<unknown[]>;
}

async function restPatch(
  table: string,
  params: string,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${params}`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PATCH ${table} [${res.status}]: ${text.slice(0, 300)}`);
  }
}

/* ─── Claude lookup (copied from backfill-funder-websites) ─── */

const SYSTEM_PROMPT = [
  'You are a research assistant that finds official websites for US nonprofit',
  'foundations and grant-making organizations. Given a foundation name and',
  'optional location, return the official website URL if you know it with',
  'reasonable confidence. Return ONLY a JSON object with no markdown formatting:',
  '{"url": "https://...", "confidence": "high"|"medium"|"low"}',
  'or if you cannot determine the website:',
  '{"url": null, "confidence": "none"}',
  '',
  'Rules:',
  '- Only return URLs you are confident are the correct official website for this specific organization',
  '- "high" = you are very confident this is the right URL (well-known foundation)',
  '- "medium" = likely correct based on the name/location match',
  '- "low" = uncertain, could be wrong',
  '- "none" = you have no idea',
  '- Do NOT guess or fabricate URLs',
  '- Do NOT return generic search URLs or directory listings',
].join('\n');

const WEB_SEARCH_PROMPT = [
  'You are finding the official website for a US nonprofit foundation.',
  'Search the web for this organization and identify its official website URL.',
  'Return ONLY a JSON object with no markdown formatting:',
  '{"url": "https://...", "confidence": "high"|"medium"|"low"}',
  'or {"url": null, "confidence": "none"} if you cannot find it.',
  '',
  'Rules:',
  '- Return the foundation\'s OWN website, not a profile on another site',
  '- SKIP directory listings (guidestar.org, candid.org, charitynavigator.org, nonprofitexplorer)',
  '- SKIP social media profiles (facebook, linkedin, twitter/x)',
  '- SKIP Wikipedia, news articles, and press releases',
  '- Prefer .org domains for nonprofits',
  '- "high" = the search confirms this is the official website',
  '- "medium" = likely correct based on search results',
].join('\n');

async function callClaude(
  system: string,
  userMessage: string,
  useWebSearch = false,
): Promise<{ url: string | null; confidence: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-api-key': ANTHROPIC_KEY,
    'anthropic-version': '2023-06-01',
  };

  const body: Record<string, unknown> = {
    model: 'claude-haiku-4-5-20251001',
    max_tokens: useWebSearch ? 1024 : 300,
    system,
    messages: [{ role: 'user', content: userMessage }],
  };
  if (useWebSearch) {
    body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
  }

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error('Anthropic API [' + resp.status + ']: ' + errText.slice(0, 200));
  }

  const data = await resp.json();
  const answer = answerFrom(data);

  // A search that broke, or whose reply was cut off, says nothing about
  // whether the funder has a website. Fail, so it isn't recorded as checked.
  if (useWebSearch && !answer?.url) {
    const failed = searchError(data);
    if (failed) throw new Error('Web search failed: ' + failed);
    if (!answer && data.stop_reason !== 'end_turn') {
      throw new Error('Claude stopped early: ' + data.stop_reason);
    }
  }
  return answer ?? { url: null, confidence: 'none' };
}

/**
 * The last `{"url": ...}` object in the reply. Claude may write around it, and
 * a reply that cites search results is split across several text blocks.
 */
function answerFrom(data: any): { url: string | null; confidence: string } | null {
  const text = (data.content || [])
    .filter((b: any) => b.type === 'text')
    .map((b: any) => b.text)
    .join('');
  const found = text.match(/\{[^{}]*"url"[^{}]*\}/g);
  if (!found) return null;
  try {
    const parsed = JSON.parse(found[found.length - 1]);
    // Only an answer Claude is fairly sure of counts
    const sure = parsed.confidence === 'high' || parsed.confidence === 'medium';
    return { url: sure ? webAddress(parsed.url) : null, confidence: parsed.confidence || 'none' };
  } catch {
    return null;
  }
}

/** `url` as an http(s) address, or null. Claude sometimes leaves the https:// out. */
function webAddress(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const full = /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(url) ? 'https://' + url : url;
  return /^https?:\/\//i.test(full) && URL.canParse(full) ? full : null;
}

/** Why a search failed, if one did. Reaching `max_uses` isn't a failure. */
function searchError(data: any): string | null {
  const codes = (data.content || [])
    .filter((b: any) => b.type === 'web_search_tool_result')
    .map((b: any) => b.content?.error_code);
  return codes.find((code: any) => code && code !== 'max_uses_exceeded') ?? null;
}

interface LookupResult {
  url: string | null;
  confidence: 'high' | 'medium' | 'low' | 'none';
  source: 'claude' | 'web-search';
}

async function lookupWebsite(
  name: string,
  city: string | null,
  state: string | null,
  ein: string | null = null,
): Promise<LookupResult> {
  const locationParts = [city, state].filter(Boolean).join(', ');
  const locationHint = locationParts ? ' (' + locationParts + ')' : '';
  const einHint = ein ? ' (EIN: ' + formatEin(ein) + ')' : '';

  // Step 1: Try Claude from training knowledge (fast, cheap)
  const step1 = await callClaude(
    SYSTEM_PROMPT,
    'What is the official website for: ' + name + locationHint + einHint,
    false,
  );

  if (step1.url) {
    return { url: step1.url, confidence: step1.confidence as LookupResult['confidence'], source: 'claude' };
  }

  // Step 2: Claude with web search (more thorough, slightly slower)
  console.log('[lookup-funder-website] Claude training returned ' + step1.confidence + ' for "' + name + '", trying web search');
  const step2 = await callClaude(
    WEB_SEARCH_PROMPT,
    'Find the official website for this nonprofit foundation: ' + name + locationHint + einHint,
    true,
  );

  return {
    url: step2.url,
    confidence: step2.confidence as LookupResult['confidence'],
    source: 'web-search',
  };
}

/* ─── Main handler ─── */

interface FunderRow {
  foundation_ein: string;
  name: string;
  city: string | null;
  state: string | null;
  website: string | null;
  website_last_checked: string | null;
}

Deno.serve(async (req) => {
  const headers = corsHeaders(req.headers.get('origin'));

  if (req.method === 'OPTIONS') return preflightResponse(req);
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }

  // ── Auth (FM-2026-06-10-02) ───────────────────────────────────────────────
  // Reject anonymous callers; accept user JWTs and service-role tokens.
  // authFromRequest() rejects is_anonymous=true and tokens without `sub`.
  try {
    await authFromRequest(req);
  } catch (e: any) {
    const status = statusForAuthError(String(e?.message));
    return new Response(
      JSON.stringify({ error: status === 401 ? 'Unauthorized' : e.message }),
      { status, headers: { ...headers, 'Content-Type': 'application/json' } },
    );
  }

  // ── Rate limit (FM-2026-06-10-02) ─────────────────────────────────────────
  // Authenticated denial-of-wallet protection: every request fans out to
  // Anthropic Claude + web-search beta, which is metered. Per-IP limit
  // mirrors the 10/min ceiling used by grant-writer and ai-draft.
  const limited = await ipRateLimit(req, {
    namespace: 'lookup-funder-website',
    limit: 10,
    extraHeaders: headers,
  });
  if (!limited.allow && limited.response) return limited.response;

  if (!ANTHROPIC_KEY) {
    return new Response(
      JSON.stringify({ error: 'ANTHROPIC_API_KEY not configured' }),
      { status: 500, headers: { ...headers, 'Content-Type': 'application/json' } },
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const funderEin = body?.funder_ein;

    if (!funderEin || typeof funderEin !== 'string') {
      return new Response(
        JSON.stringify({ error: 'funder_ein is required' }),
        { status: 400, headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    // Query the funder by foundation_ein
    const rows = (await restQuery(
      'funders',
      `foundation_ein=eq.${encodeURIComponent(funderEin)}&select=foundation_ein,name,city,state,website,website_last_checked&limit=1`,
    )) as FunderRow[];

    if (rows.length === 0) {
      return new Response(
        JSON.stringify({ url: null, confidence: 'none', error: 'Funder not found' }),
        { status: 404, headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    const funder = rows[0];

    // Cache hit: website already set
    if (funder.website) {
      return new Response(
        JSON.stringify({ url: funder.website, confidence: 'high', source: 'cache' }),
        { headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    // Already tried and failed: don't retry
    if (funder.website_last_checked) {
      return new Response(
        JSON.stringify({ url: null, confidence: 'none', source: 'cache' }),
        { headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    // Run the two-step Claude lookup
    console.log('[lookup-funder-website] Looking up website for:', funder.name, `(EIN: ${funderEin})`);
    const result = await lookupWebsite(funder.name, funder.city, funder.state, funderEin);

    // Write results back to the funders table
    const now = new Date().toISOString();
    const patch: Record<string, unknown> = { website_last_checked: now };
    if (result.url) {
      patch.website = result.url;
    }

    await restPatch(
      'funders',
      `foundation_ein=eq.${encodeURIComponent(funderEin)}`,
      patch,
    );

    console.log(
      '[lookup-funder-website]',
      funder.name,
      '->',
      result.url ?? 'null',
      `(${result.confidence}, ${result.source})`,
    );

    return new Response(
      JSON.stringify({
        url: result.url,
        confidence: result.confidence,
        source: result.source,
      }),
      { headers: { ...headers, 'Content-Type': 'application/json' } },
    );
  } catch (err: unknown) {
    console.error('[lookup-funder-website] Error:', err);
    return new Response(
      JSON.stringify({ error: sanitiseError(err, 'Internal server error') }),
      { status: 500, headers: { ...headers, 'Content-Type': 'application/json' } },
    );
  }
});
