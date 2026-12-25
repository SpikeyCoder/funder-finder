/**
 * fetch-grant-deadline: scrape a funder's grant page and extract the deadline using Claude.
 *
 * POST body: { url: string, funder_name?: string }
 * Response:  { deadline: string | null, confidence: "high"|"medium"|"low"|"none", notes: string, sure: boolean }
 * `sure`: the page states it and it hasn't passed. Only then is it saved without asking.
 */

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';

import { safeFetch, SSRFBlockedError } from '../_shared/safe_fetch.ts';
import { ipRateLimit } from '../_shared/rate_limit.ts';
import { corsHeaders } from '../_shared/cors.ts';
import { authFromRequest, statusForAuthError } from '../_shared/auth.ts';
import { cronAuthorized } from '../_shared/cron_auth.ts';

const NOT_FOUND = { deadline: null, confidence: 'none', sure: false };

/** Whether this is a day on the calendar, as "2027-01-31". */
function isDay(value: unknown): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Strip HTML tags and collapse whitespace for a readable plain-text excerpt
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

Deno.serve(async (req: Request) => {
  const cors = corsHeaders(req.headers.get('origin'), { methods: 'POST, OPTIONS' });

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });

  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  // Signed-in people, and the scheduler
  if (!cronAuthorized(req, Deno.env.get('CRON_SECRET') || '')) {
    try {
      await authFromRequest(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json({ error: message }, statusForAuthError(message));
    }
  }

  // Each call fetches a page and asks Claude
  const limited = await ipRateLimit(req, {
    namespace: 'fetch-grant-deadline',
    limit: 10,
    windowMs: 60_000,
    extraHeaders: cors,
  });
  if (!limited.allow) return limited.response!;

  if (!ANTHROPIC_API_KEY) {
    return json({ error: 'ANTHROPIC_API_KEY not configured' }, 500);
  }

  let body: { url?: string; funder_name?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { url, funder_name = '' } = body;
  if (!url || typeof url !== 'string') {
    return json({ error: 'url is required' }, 400);
  }

  // Validate URL
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return json({ error: 'URL must use http or https' }, 400);
    }
  } catch {
    return json({ error: 'Invalid URL' }, 400);
  }

  // Fetch the grant page via SSRF-aware wrapper.
  //
  // FM-2026-06-05-01: `safeFetch` enforces:
  //   - http(s) scheme only,
  //   - resolved IP is not in any private / loopback / link-local /
  //     reserved / cloud-metadata range (covers AWS / GCP / Azure IMDS),
  //   - redirects are re-validated per hop (defeats DNS rebinding /
  //     redirect pivot to internal endpoints).
  // SSRF rejections are returned to the caller as 400 so a misconfigured
  // grant URL surfaces visibly instead of silently failing as 'no
  // deadline found' — the latter would let an attacker side-channel the
  // SSRF guard by inferring 'no fetch happened' vs 'fetch happened'.
  let pageText = '';
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const resp = await safeFetch(parsedUrl.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 FunderMatch-Bot/1.0',
        'Accept': 'text/html',
      },
    });
    clearTimeout(timeout);
    // A PDF or an image has no text to read this way
    if (resp.ok && /^text\/|xhtml|^$/i.test(resp.headers.get('content-type') ?? '')) {
      const raw = await resp.text();
      pageText = htmlToText(raw).slice(0, 6000); // limit to ~6k chars for context
    }
  } catch (err) {
    if (err instanceof SSRFBlockedError) {
      console.warn(`fetch-grant-deadline SSRF blocked: ${err.message}`);
      return json({ error: 'URL refers to a private, reserved, or cloud-metadata address.' }, 400);
    }
    console.warn('fetch-grant-deadline: page not read:', err);
  }
  // Without the page there is nothing to read a date from
  if (!pageText) return json({ ...NOT_FOUND, notes: "That page couldn't be read" });

  // Ask Claude to extract the deadline
  const systemPrompt = `You are a grant research assistant. Extract the application deadline from the provided webpage text. Return ONLY valid JSON with these fields:
- "deadline": the deadline date in YYYY-MM-DD format, or null if the page gives none
- "confidence": "high" only if the page states the full date, with its year, as the application deadline, "medium" if inferred, "low" if uncertain, "none" if no deadline found
- "notes": a brief one-sentence explanation (e.g. "Found 'Applications due March 15, 2026' in body text")

Today's date is ${new Date().toISOString().split('T')[0]}.
If the deadline has already passed, still return it. Return only the JSON object, no markdown.`;

  const userPrompt = `Funder: ${funder_name || 'Unknown'}
URL: ${url}

Page content:
${pageText}`;

  let deadline: string | null = null;
  let confidence: string = 'none';
  let notes = 'Could not extract deadline';

  try {
    const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 256,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });

    if (claudeResp.ok) {
      const claudeData = await claudeResp.json();
      const text = claudeData.content?.[0]?.text?.trim() || '';
      // The JSON alone, without a code fence or a sentence after it
      const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      deadline = parsed.deadline || null;
      confidence = parsed.confidence || 'none';
      notes = String(parsed.notes || '');

      if (deadline && !isDay(deadline)) {
        deadline = null;
        confidence = 'none';
        notes = "The page's deadline couldn't be read as a date";
      }
    } else {
      console.error('fetch-grant-deadline: Claude answered', claudeResp.status);
    }
  } catch (err) {
    // Return gracefully with no deadline
    console.error('fetch-grant-deadline: no answer to read:', err);
  }

  // The day it still is somewhere: a US evening is already tomorrow in UTC
  const today = new Date(Date.now() - 12 * 3_600_000).toISOString().slice(0, 10);
  return json({ deadline, confidence, notes, sure: deadline !== null && confidence === 'high' && deadline >= today });
});
