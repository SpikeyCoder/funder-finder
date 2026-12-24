import { draftEventFromLine, textFromMessage } from './claude.ts';

function assertEquals(actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

const line = (event: unknown) => `data: ${JSON.stringify(event)}`;

Deno.test('textFromMessage skips a leading thinking block', () => {
  assertEquals(
    textFromMessage({
      stop_reason: 'end_turn',
      content: [{ type: 'thinking' }, { type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }],
    }),
    '{"a":1}',
  );
});

Deno.test('textFromMessage throws on a declined or cut-off response', () => {
  for (const stop_reason of ['refusal', 'max_tokens']) {
    let threw = false;
    try {
      textFromMessage({ stop_reason, content: [{ type: 'text', text: '{"a":1}' }] });
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  }
});

Deno.test('draftEventFromLine passes on text and ignores thinking', () => {
  assertEquals(
    draftEventFromLine(line({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } }), true),
    { text: 'Hi' },
  );
  assertEquals(
    draftEventFromLine(line({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hm' } }), true),
    null,
  );
  assertEquals(draftEventFromLine(line({ type: 'ping' }), true), null);
  assertEquals(draftEventFromLine('event: ping', true), null);
  assertEquals(draftEventFromLine('data: {not json', true), null);
});

Deno.test('draftEventFromLine reports how the draft ended', () => {
  const stop = (stop_reason: string, hasText = true) =>
    draftEventFromLine(line({ type: 'message_delta', delta: { stop_reason } }), hasText);
  assertEquals(stop('end_turn'), null);
  assertEquals('error' in stop('refusal')!, true);
  assertEquals('text' in stop('max_tokens')!, true);
  // Thinking used the whole limit: the notice alone must not pass for a draft
  assertEquals('error' in stop('max_tokens', false)!, true);
});

Deno.test('draftEventFromLine reports an error sent mid-stream', () => {
  const event = draftEventFromLine(line({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), true);
  assertEquals('error' in event!, true);
});
