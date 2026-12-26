/**
 * fetch-grant-deadline: scrape a funder's grant page and extract the deadline using Claude.
 * A page that gives none is followed to the page of the same site that may.
 *
 * POST body: { url: string, funder_name?: string, funder_page?: boolean }
 *   `funder_page`: `url` is the funder's site, not a particular grant's page.
 * Response:  { deadline: string | null, confidence: "high"|"medium"|"low"|"none", notes: string,
 *              sure: boolean, steps: string | null, url: string }
 * `deadline`: the first thing an applicant has to send, a letter of inquiry say.
 * `sure`: the page states it, on the site asked about, and it hasn't passed. Only then is it saved without asking.
 * `steps`: what is due when, if it isn't simply an application. `url`: the page it is from.
 */

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';

import { safeFetch, SSRFBlockedError } from '../_shared/safe_fetch.ts';
import { ipRateLimit } from '../_shared/rate_limit.ts';
import { corsHeaders } from '../_shared/cors.ts';
import { authFromRequest, statusForAuthError } from '../_shared/auth.ts';
import { cronAuthorized } from '../_shared/cron_auth.ts';

const NOT_FOUND = { deadline: null, confidence: 'none', sure: false, steps: null };

/** The most pages read for one deadline: a homepage, its grants page, and that one's page of dates, say. */
const MOST_PAGES = 3;
const MOST_LINKS = 40;
const MOST_HTML = 500_000;

/** Links that may lead to a deadline. */
const MAY_HAVE_DATES = /appl|grant|fund|deadline|guideline|\bloi\b|inquir|propos|procedure|process|timeline|calendar|cycle|eligib|faq|how[ -]to|submi/i;

interface Link { text: string; url: string }

/**
 * The links of a page at `pageUrl` to other pages of `site` (or its subdomains) that may give a deadline.
 * None if it was redirected to another domain, which may not be the funder's.
 */
function linksToFollow(html: string, pageUrl: string, site: string, read: Set<string>): Link[] {
  const links = new Map<string, Link>();
  // Each tag is looked at alone, so a page of broken ones can't take long
  for (const piece of html.split(/<a(?=\s)/i).slice(1)) {
    const end = piece.indexOf('>');
    const href = piece.slice(0, Math.min(end, 2000)).match(/\shref\s{0,5}=\s{0,5}(["'])(.{1,500}?)\1/is)?.[2];
    if (end < 0 || !href) continue;
    const inner = piece.slice(end + 1, end + 1000).split(/<\/a/i)[0];
    const address = href.trim().replace(/&amp;/g, '&');
    if (!URL.canParse(address, pageUrl)) continue;
    const link = new URL(address, pageUrl);
    link.hash = '';
    if (!/^https?:$/.test(link.protocol) || !isOnSite(link.href, site)) continue;
    if (read.has(pageKey(link.href)) || links.has(pageKey(link.href))) continue;
    if (/\.(pdf|docx?|xlsx?|pptx?|zip|jpe?g|png|gif|svg|mp4)$/i.test(link.pathname)) continue;
    const text = htmlToText(inner).slice(0, 80);
    if (MAY_HAVE_DATES.test(`${text} ${link.pathname}`)) links.set(pageKey(link.href), { text, url: link.href });
    if (links.size === MOST_LINKS) break;
  }
  return [...links.values()];
}

/** Whether `address` is on `site` or a subdomain of it. */
function isOnSite(address: string, site: string): boolean {
  const host = new URL(address).hostname.replace(/^www\./, '');
  return host === site || host.endsWith(`.${site}`);
}

/** The same for addresses that differ only in what doesn't matter. */
function pageKey(address: string): string {
  const { hostname, pathname, search } = new URL(address);
  return `${hostname.replace(/^www\./, '')}${pathname.replace(/\/+$/, '')}${search}`;
}

const inWords = (day: string) =>
  new Date(day).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** Whether this is a day on the calendar, as "2027-01-31". */
function isDay(value: unknown): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const withoutCode = (html: string) =>
  html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');

// Strip HTML tags and collapse whitespace for a readable plain-text excerpt
function htmlToText(html: string): string {
  return html
    .replace(/<[^<>]+>/g, ' ')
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

  let body: { url?: string; funder_name?: string; funder_page?: boolean };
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
  const readPage = async (address: string): Promise<{ html: string; url: string } | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await safeFetch(address, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 FunderMatch-Bot/1.0',
          'Accept': 'text/html',
        },
      });
      // A PDF or an image has no text to read this way
      if (!resp.ok || !/^text\/|xhtml|^$/i.test(resp.headers.get('content-type') ?? '')) return null;
      return { html: withoutCode(await resp.text()).slice(0, MOST_HTML), url: resp.url || address };
    } catch (err) {
      if (err instanceof SSRFBlockedError) throw err;
      console.warn('fetch-grant-deadline: page not read:', err);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const systemPrompt = `You are a grant research assistant. Find what an applicant has to submit, and by when, in the provided webpage text. Return ONLY valid JSON with these fields:
- "steps": what a new applicant has to submit, in order, each as {"what": "letter of inquiry", "date": "YYYY-MM-DD"}. Include a required letter of inquiry, registration or concept paper as well as the application. Leave out dates when applications open, decisions, awards, reports and events. [] if the page gives no such date
- "confidence": "high" only if the page states every one of those dates in full, with its year, as a deadline, "medium" if a date is inferred, or if the page gives different programs different deadlines, "low" if uncertain, "none" if no deadline found
- "notes": a brief one-sentence explanation (e.g. "Found 'Applications due March 15, 2026' in body text")
- "next": if the page gives no such date, the number of the listed link most likely to lead to the deadline, or null if none is likely

Today's date is ${new Date().toISOString().split('T')[0]}.
If there are several rounds, give only the steps of the first round a new applicant can still enter. If every deadline has already passed, still return the latest round's. Return only the JSON object, no markdown.`;

  // deno-lint-ignore no-explicit-any
  const askClaude = async (address: string, text: string, links: Link[]): Promise<any> => {
    const userPrompt = `Funder: ${funder_name || 'Unknown'}
URL: ${address}

Page content:
${text}${links.length ? `\n\nLinks on the page:\n${links.map((l, n) => `${n + 1}. ${l.text} (${new URL(l.url).pathname.slice(0, 120)})`).join('\n')}` : ''}`;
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
          max_tokens: 512,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
      });
      if (!claudeResp.ok) {
        console.error('fetch-grant-deadline: Claude answered', claudeResp.status);
        return null;
      }
      const reply = (await claudeResp.json()).content?.[0]?.text?.trim() || '';
      // The JSON alone, without a code fence or a sentence after it
      return JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
    } catch (err) {
      // Return gracefully with no deadline
      console.error('fetch-grant-deadline: no answer to read:', err);
      return null;
    }
  };

  const site = parsedUrl.hostname.replace(/^www\./, '');
  const read = new Set<string>();
  let address = parsedUrl.toString();
  let notes = 'Could not extract deadline';

  while (read.size < MOST_PAGES) {
    const first = read.size === 0;
    read.add(pageKey(address));
    let page;
    try {
      page = await readPage(address);
    } catch (err) {
      console.warn(`fetch-grant-deadline SSRF blocked: ${(err as Error).message}`);
      if (first) return json({ error: 'URL refers to a private, reserved, or cloud-metadata address.' }, 400);
      break;
    }
    const text = page && htmlToText(page.html).slice(0, 6000); // limit to ~6k chars for context
    if (!page || !text) {
      // Without the page there is nothing to read a date from
      if (first) return json({ ...NOT_FOUND, url, notes: "That page couldn't be read" });
      break;
    }
    const links = read.size < MOST_PAGES ? linksToFollow(page.html, page.url, site, read) : [];
    const answer = await askClaude(address, text, links);
    if (!answer) break;

    const given = Array.isArray(answer.steps) ? answer.steps : [];
    const steps = given.filter((s: { date?: unknown }) => isDay(s?.date))
      .map((s: { what?: unknown; date: string }) => ({ what: String(s.what || 'application').slice(0, 60), date: s.date }))
      .sort((a: { date: string }, b: { date: string }) => a.date.localeCompare(b.date)) as { what: string; date: string }[];
    if (steps.length) {
      // The day it still is somewhere: a US evening is already tomorrow in UTC
      const today = new Date(Date.now() - 12 * 3_600_000).toISOString().slice(0, 10);
      // Once the first step is over, the next is only for those who took it, so that needs a person
      const { date: deadline } = steps.find((s) => s.date >= today) ?? steps[steps.length - 1];
      const confidence = answer.confidence || 'none';
      const onlyApplication = steps.length === 1 && /^(full |grant |online )*(application|proposal)s?$/i.test(steps[0].what);
      const listed = steps.map((s) => `${s.what} by ${inWords(s.date)}`).join(', then ');
      return json({
        deadline,
        confidence,
        notes: String(answer.notes || ''),
        // Another page of a grant's own site may be about another grant, and another site another funder
        sure: confidence === 'high' && steps.length === given.length && steps[0].date >= today && (first || body.funder_page === true) && isOnSite(page.url, site),
        steps: onlyApplication ? null : (listed.charAt(0).toUpperCase() + listed.slice(1)).slice(0, 500),
        url: first ? url : address,
      });
    }
    notes = given.length ? "The page's deadline couldn't be read as a date" : String(answer.notes || notes);
    const next = links[Number(answer.next) - 1];
    if (!next) break;
    address = next.url;
  }
  return json({ ...NOT_FOUND, url, notes });
});
