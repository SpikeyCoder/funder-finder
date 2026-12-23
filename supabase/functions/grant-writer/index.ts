/**
 * grant-writer — Supabase Edge Function
 *
 * Generates a complete, funder-specific grant application draft using Claude.
 *
 * Features:
 *   1. Past grant upload + style matching (optional)
 *   2. Deep web research for data-backed narratives
 *   3. Streaming SSE output
 *
 * Receives: { funder, mission, orgDetails, uploadedFilePaths?, sessionId? }
 * Returns:  Server-Sent Events stream with { text } chunks
 *
 * MIGRATED TO LOCAL JWT AUTH: Uses auth.ts (local JWT decode + service-role client)
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import { isGrantWriterUploadPath, uploadText } from '../_shared/upload_text.ts';
import { analyzeStyle, type StyleGuide } from './style-analysis.ts';
import { performResearch, type ResearchData } from '../_shared/research.ts';
import { buildPrompt } from './prompt-builder.ts';
import { CLAUDE_REQUEST, CUT_OFF_NOTICE, claudeHeaders, draftEventFromLine } from '../_shared/claude.ts';
import { isProfileOrg, profileFacts } from '../_shared/draft_rules.ts';
import { authFromRequest, adminClient } from "../_shared/auth.ts";
import { ipRateLimit } from "../_shared/rate_limit.ts";

// ── Config ──────────────────────────────────────────────────────────────────

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';
const TAVILY_API_KEY = Deno.env.get('TAVILY_API_KEY') || '';

// FM-2026-06-12-02: CORS allowlist now sourced from `_shared/cors.ts`.
// See compliance/cors-consolidation-2026-06-12.md.
import { corsHeaders as _sharedCorsHeaders } from '../_shared/cors.ts';

function corsHeaders(requestOrigin: string | null): Record<string, string> {
  return _sharedCorsHeaders(requestOrigin);
}

// ── Download file from Supabase Storage ─────────────────────────────────────

async function downloadFile(
  supabase: ReturnType<typeof createClient>,
  path: string,
): Promise<Blob | null> {
  const { data, error } = await supabase.storage
    .from('grant-uploads')
    .download(path);

  if (error || !data) {
    console.error(`Failed to download ${path}:`, error?.message);
    return null;
  }

  return data;
}

// ── SSE helpers ─────────────────────────────────────────────────────────────

function sseEvent(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function sseDone(): string {
  return 'data: [DONE]\n\n';
}

function ssePhase(phase: string): string {
  return sseEvent({ phase });
}

// ── Main handler ────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  const headers = {
    ...corsHeaders(origin),
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  };

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders(origin) });
  }

  // Per-IP rate limit (FM-2026-06-10-03): authenticated denial-of-wallet
  // protection for the grant-writer endpoint.
  const _ipLimit = await ipRateLimit(req, {
    namespace: 'grant-writer',
    limit: 10,
  });
  if (!_ipLimit.allow && _ipLimit.response) return _ipLimit.response;


  try {
    // Verify user is authenticated
    const { userId } = await authFromRequest(req);
    const supabase = adminClient();

    const body = await req.json();
    const funder = body.funder;
    const mission = typeof body.mission === 'string' ? body.mission.trim() : '';
    const orgDetails = body.orgDetails || {};
    const requestedFilePaths: string[] = Array.isArray(body.uploadedFilePaths)
      ? (body.uploadedFilePaths as unknown[]).filter(
          (p): p is string => typeof p === 'string',
        )
      : [];

    if (!funder || !mission) {
      return new Response(
        JSON.stringify({ error: 'Missing required fields: funder, mission' }),
        { status: 400, headers: corsHeaders(origin) },
      );
    }

    // ── Authorize uploaded storage paths ──────────────────────────────────
    //
    // SECURITY (BOLA / IDOR — OWASP API1:2023, A01:2021, CWE-639, CWE-285,
    // CWE-22): `uploadedFilePaths` is fully attacker-controlled and every
    // download below runs under the service-role client, which bypasses
    // storage RLS entirely. The frontend uploads transient session files to
    // the `grant-uploads` bucket using the path convention
    // `${sessionId}/${uuid}.${ext}`, where `sessionId` is a client-side
    // random UUID — the path contains NO user identifier, so it proves
    // nothing about ownership and these objects are never recorded in
    // `application_knowledge_base`. The authoritative owner is the auth uid
    // Supabase Storage records on the object row when the file is uploaded
    // through the authenticated browser client. We verify every requested
    // path is owned by the caller via the `owned_grant_uploads` database
    // function before any download. Any path that is missing,
    // malformed, or not owned by the caller fails the whole request with a
    // clear error — files are never silently dropped.
    const validatedFilePaths: string[] = [];
    if (requestedFilePaths.length > 0) {
      // A path the app doesn't upload to falls through to the rejection below.
      const wellFormed = requestedFilePaths.filter(isGrantWriterUploadPath);

      // `userId` is the verified JWT `sub`; it must be a UUID before we
      // pass it to the ownership lookup. Bail closed if that invariant
      // ever breaks rather than issuing a query with an unexpected value.
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          userId,
        )
      ) {
        throw new Error('Unexpected authenticated user id format');
      }

      let ownedNames = new Set<string>();
      if (wellFormed.length > 0) {
        const { data: objs, error: objErr } = await supabase.rpc('owned_grant_uploads', {
          p_user_id: userId,
          p_names: wellFormed,
        });

        if (objErr) {
          console.error(
            'grant-writer: storage ownership lookup failed:',
            objErr.message,
          );
          return new Response(
            JSON.stringify({
              error:
                'Unable to verify your uploaded files right now. Please try again in a moment.',
            }),
            {
              status: 503,
              headers: {
                ...corsHeaders(origin),
                'Content-Type': 'application/json',
              },
            },
          );
        }

        ownedNames = new Set(
          ((objs ?? []) as Array<{ name: string }>).map((o) => o.name),
        );
      }

      const accepted = requestedFilePaths.filter((p) => ownedNames.has(p));
      if (accepted.length !== requestedFilePaths.length) {
        console.warn(
          `grant-writer: rejecting request — user ${userId} referenced ` +
            `${requestedFilePaths.length - accepted.length} storage path(s) ` +
            `that are malformed or not owned by them`,
        );
        return new Response(
          JSON.stringify({
            error:
              'Some uploaded files could not be verified as belonging to you. Please re-upload your files and try again.',
          }),
          {
            status: 403,
            headers: {
              ...corsHeaders(origin),
              'Content-Type': 'application/json',
            },
          },
        );
      }

      validatedFilePaths.push(...accepted);
    }

    if (!ANTHROPIC_API_KEY) {
      return new Response(
        JSON.stringify({ error: 'ANTHROPIC_API_KEY not configured' }),
        { status: 500, headers: corsHeaders(origin) },
      );
    }

    // ── Stream response ───────────────────────────────────────────────────
    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        const send = (data: string) => controller.enqueue(enc.encode(data));

        try {
          // ── Phase 1: Build a corpus of the org's writing to learn from ─
          //
          // FM-IC-AI-002: we learn both from documents uploaded in this
          // session AND from the org's past applications in the knowledge
          // base, prioritising ones the user marked as `awarded`. This makes
          // every draft "resurface and learn from past successful
          // applications" even when nothing is uploaded this session.
          let styleGuide: StyleGuide | null = null;
          const MAX_CORPUS_DOCS = 4;
          const grantTexts: string[] = [];
          let uploadedUsed = 0;

          send(ssePhase('analyzing'));

          // 1a. Transient session uploads (ownership verified above).
          const uploadsToRead = validatedFilePaths.slice(0, 3);
          for (const path of uploadsToRead) {
            const file = await downloadFile(supabase, path);
            if (file) {
              try {
                const text = await uploadText(file, path);
                if (text.length > 100) {
                  grantTexts.push(text);
                  uploadedUsed++;
                }
              } catch (err) {
                console.error(`Text extraction failed for ${path}:`, err);
              }
            }
          }

          // 1b. Resurface the org's past applications from the knowledge base.
          //     Awarded entries first, then the most recent of anything else
          //     the user has opted into learning from.
          let learnedAwarded = 0;
          let learnedTotal = 0;
          try {
            const remaining = Math.max(0, MAX_CORPUS_DOCS - grantTexts.length);
            if (remaining > 0) {
              const { data: awardedRows } = await supabase
                .from('application_knowledge_base')
                .select('content, title, outcome')
                .eq('user_id', userId)
                .eq('use_for_learning', true)
                .neq('source_type', 'reference_doc')
                .eq('outcome', 'awarded')
                .order('created_at', { ascending: false })
                .limit(remaining);

              let picked = (awardedRows ?? []) as Array<{ content: unknown }>;
              learnedAwarded = picked.length;

              if (picked.length < remaining) {
                const { data: otherRows } = await supabase
                  .from('application_knowledge_base')
                  .select('content, title, outcome')
                  .eq('user_id', userId)
                  .eq('use_for_learning', true)
                  .neq('source_type', 'reference_doc')
                  .neq('outcome', 'awarded')
                  .order('created_at', { ascending: false })
                  .limit(remaining - picked.length);
                picked = picked.concat((otherRows ?? []) as Array<{ content: unknown }>);
              }

              for (const row of picked) {
                if (typeof row.content === 'string' && row.content.length > 100) {
                  grantTexts.push(row.content);
                  learnedTotal++;
                }
              }
            }
          } catch (err) {
            // The learning corpus is a best-effort enhancement — never fail
            // the whole draft if the knowledge-base lookup has a problem.
            console.error('Knowledge-base learning lookup failed:', err);
          }

          // Tell the client what the draft is learning from so the UI can show
          // an honest "learning from N of your past applications" indicator.
          send(sseEvent({
            learnedFrom: {
              uploads: uploadedUsed,
              unreadUploads: uploadsToRead.length - uploadedUsed,
              pastApplications: learnedTotal,
              awarded: learnedAwarded,
            },
          }));

          if (grantTexts.length > 0) {
            styleGuide = await analyzeStyle(grantTexts, ANTHROPIC_API_KEY);
            if (styleGuide) {
              send(sseEvent({ styleAnalysis: true, sections: styleGuide.sectionOrder.length }));
            }
          }

          // ── Phase 2: Deep research ──────────────────────────────────────
          send(ssePhase('researching'));

          let research: ResearchData | null = null;
          try {
            research = await performResearch(
              mission,
              orgDetails.geoFocus || '',
              orgDetails.targetPop || '',
              TAVILY_API_KEY || undefined,
              ANTHROPIC_API_KEY,
            );
            send(
              sseEvent({
                researchComplete: true,
                statsFound: research.statistics.length,
                sourcesFound: research.findings.length,
                fallback: research.fallbackUsed,
              }),
            );
          } catch (err) {
            console.error('Research failed:', err);
            // Continue without research
          }

          // ── Phase 3: Build prompt and stream Claude response ────────────
          send(ssePhase('generating'));

          // The profile adds to the form when the draft is for its organization
          const { data: profile, error: profileError } = await supabase
            .from('user_profiles')
            .select('organization_name, org_type, fields_of_work, city, state, county')
            .eq('id', userId)
            .maybeSingle();
          if (profileError) console.error('Profile lookup failed:', profileError.message);

          const { system, userMessage } = buildPrompt(
            funder,
            mission,
            orgDetails,
            styleGuide,
            research,
            isProfileOrg(orgDetails.orgName, profile) ? profileFacts(profile) : new Map(),
          );

          const claudeResponse = await fetch(
            'https://api.anthropic.com/v1/messages',
            {
              method: 'POST',
              headers: claudeHeaders(ANTHROPIC_API_KEY),
              body: JSON.stringify({
                ...CLAUDE_REQUEST,
                max_tokens: 16000,
                stream: true,
                system,
                messages: [{ role: 'user', content: userMessage }],
              }),
            },
          );

          if (!claudeResponse.ok) {
            const errBody = await claudeResponse.text();
            console.error('Claude API error:', claudeResponse.status, errBody);
            send(sseEvent({ error: `AI generation failed (${claudeResponse.status})` }));
            send(sseDone());
            return; // `finally` closes the stream
          }

          // Parse Claude SSE stream
          const reader = claudeResponse.body!.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let hasText = false;
          let ended = false;

          while (true) {
            const { done: readerDone, value } = await reader.read();
            if (readerDone) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              if (line.includes('"message_stop"')) ended = true;
              const event = draftEventFromLine(line, hasText);
              if (!event) continue;
              if ('error' in event) ended = true;
              if ('text' in event) hasText = true;
              send(sseEvent(event));
            }
          }

          // The connection to Claude closed partway
          if (!ended) send(sseEvent(hasText ? { text: CUT_OFF_NOTICE } : { error: 'Generation failed' }));
          send(sseDone());
        } catch (err) {
          console.error('Stream error:', err);
          send(
            sseEvent({
              error: 'Generation failed',
            }),
          );
          send(sseDone());
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, { headers });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Request error:', message);

    // Detect auth-related errors specifically; everything else is a server error.
    const isAuthError = /authorization|jwt|token|unauthorized|missing.*auth/i.test(message);
    const status = isAuthError ? 401 : 500;
    const userMessage = isAuthError
      ? 'Your session has expired. Please sign in again to continue.'
      : 'Something went wrong while preparing your draft. Please try again in a moment.';

    return new Response(
      JSON.stringify({ error: userMessage }),
      { status, headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' } },
    );
  }
});
