/**
 * claude.ts — Shared Claude Messages API settings and response parsing for
 * the draft writers' calls (style analysis, fallback research, drafts).
 */

/**
 * Request fields every call sends.
 *
 * - model: undated ID. Retirement dates:
 *   https://platform.claude.com/docs/en/about-claude/model-deprecations
 * - output_config: thinking can't be turned off on this model, and its tokens
 *   count toward `max_tokens`. Low effort keeps the wait before the first word
 *   short. The model rejects `temperature`, so none of the calls send it.
 * - fallbacks: when the model declines a request, the API retries it on the
 *   model Anthropic recommends, in the same response. Needs the beta header
 *   in `claudeHeaders`.
 */
export const CLAUDE_REQUEST = {
  model: 'claude-sonnet-5-6',
  output_config: { effort: 'low' },
  fallbacks: 'default',
} as const;

export function claudeHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'server-side-fallback-2026-07-01',
  };
}

/**
 * The text of a non-streamed response. A response can begin with a thinking
 * block, so blocks are picked by type, never by position. Throws when the
 * model declined or ran out of tokens, since the text is then not usable JSON.
 */
export function textFromMessage(
  message: {
    stop_reason?: string | null;
    content?: Array<{ type: string; text?: string }>;
  },
): string {
  if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
    throw new Error(`Claude stopped early: ${message.stop_reason}`);
  }
  return (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

export type DraftEvent = { text: string } | { error: string };

export const CUT_OFF_NOTICE =
  '\n\n**This draft was cut off, so it has no list of the details that were filled in for you. Check every figure, date and plan before you use it.**\n';

/**
 * What one line of Claude's event stream means for the client, or null when
 * there is nothing to pass on (thinking, pings, block boundaries).
 * `hasText` says whether any of the draft has been sent already.
 */
export function draftEventFromLine(line: string, hasText: boolean): DraftEvent | null {
  if (!line.startsWith('data: ')) return null;

  let event;
  try {
    event = JSON.parse(line.slice(6));
  } catch {
    return null;
  }

  if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
    return event.delta.text ? { text: event.delta.text } : null;
  }
  if (event.type === 'message_delta') {
    if (event.delta?.stop_reason === 'refusal') {
      return { error: 'The AI declined to write this draft. Please adjust your details and try again.' };
    }
    if (event.delta?.stop_reason === 'max_tokens') {
      return hasText
        ? { text: CUT_OFF_NOTICE }
        : { error: 'The AI ran out of room before it wrote any of the draft. Please try again.' };
    }
  }
  if (event.type === 'error') {
    console.error('Claude stream error:', event.error?.type, event.error?.message);
    return { error: 'AI generation was interrupted. Please try again.' };
  }
  return null;
}
