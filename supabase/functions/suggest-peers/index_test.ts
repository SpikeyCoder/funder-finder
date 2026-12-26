// Run: deno test --allow-env supabase/functions/suggest-peers
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { SignJWT } from 'npm:jose@5.9.6';

const SECRET = 'a-test-secret-that-is-long-enough-for-hs256';
Deno.env.set('SUPABASE_URL', 'http://db.test');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-test');
Deno.env.set('ANTHROPIC_API_KEY', 'ai-test');
Deno.env.set('JWT_SECRET', SECRET);

let handler!: (req: Request) => Promise<Response>;
const realServe = Deno.serve;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; };
await import('./index.ts');
// deno-lint-ignore no-explicit-any
(Deno as any).serve = realServe;

const session = (sub?: string, extra = {}) => {
  const jwt = new SignJWT({ role: 'authenticated', ...extra }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h');
  return (sub ? jwt.setSubject(sub) : jwt).sign(new TextEncoder().encode(SECRET));
};

/** Asks for peers, with `allowed` as the daily allowance's answer. */
async function ask(allowed: boolean | ((key: string) => boolean), token: string | null, body: Record<string, unknown> = { mission: 'robotics tutoring' }) {
  const real = globalThis.fetch;
  const allowances: { p_key: string; p_limit: number }[] = [];
  const prompts: string[] = [];
  const searches: string[] = [];
  const states: (string | null)[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/rpc/check_rate_limit')) {
      const asked = JSON.parse(init.body as string);
      if (asked.p_window_seconds !== 86_400) return Response.json(true);
      allowances.push(asked);
      return Response.json(typeof allowed === 'function' ? allowed(asked.p_key) : allowed);
    }
    if (url.startsWith('https://api.anthropic.com/')) {
      prompts.push(JSON.parse(init.body as string).messages[0].content);
      return Response.json({ content: [{ text: '["after-school"]' }] });
    }
    assert(url.includes('/rest/v1/foundation_grants'), url);
    searches.push(new URL(url).searchParams.get('purpose_words')!);
    states.push(new URL(url).searchParams.get('grantee_state'));
    return Response.json(['Individuals (aggregate)', 'Robot Tutors'].map((grantee_name) => ({ grantee_name, grantee_city: 'Boston', grantee_state: 'MA' })));
  }) as typeof fetch;
  try {
    const res = await handler(new Request('http://fn.test', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.7', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }));
    return { status: res.status, answer: await res.json(), allowances, prompts, searches, states };
  } finally {
    globalThis.fetch = real;
  }
}

Deno.test('everyone who is not signed in shares one allowance', async () => {
  const anonymous = await session('someone', { is_anonymous: true });
  for (const token of [null, 'sb_publishable_key', await session(), anonymous]) {
    const { allowances, prompts } = await ask(true, token);
    assertEquals(allowances.map((a) => [a.p_key, a.p_limit]), [['suggest-peers-ai:signed-out', 200]]);
    assertEquals(prompts.length, 1);
  }
});

Deno.test('an account has its own allowance, within one for all accounts', async () => {
  const own = ['suggest-peers-ai:account:user-1', 300];
  const all = ['suggest-peers-ai:accounts', 500];
  for (const [usedUp, asked, uses] of [[null, [own, all], 1], [own[0], [own], 0], [all[0], [own, all], 0]] as const) {
    const { allowances, prompts } = await ask((key) => key !== usedUp, await session('user-1'));
    assertEquals(allowances.map((a) => [a.p_key, a.p_limit]), asked as unknown as [string, number][]);
    assertEquals(prompts.length, uses);
  }
});

Deno.test('past the allowance peers are still suggested, without AI', async () => {
  const { status, answer, prompts } = await ask(false, null);
  assertEquals(prompts, []);
  assertEquals(status, 200);
  assertEquals(answer.peers, ['Robot Tutors']);
  assertEquals(answer.debug.usedLLM, false);
});

Deno.test('a request without a mission uses none of the allowance', async () => {
  const { status, allowances } = await ask(true, null, { mission: ' ' });
  assertEquals([status, allowances.length], [400, 0]);
});

Deno.test('the prompt quotes only so much of each field', async () => {
  const long = 'x'.repeat(50_000);
  const { prompts: [short] } = await ask(true, null, { mission: 'm', locationServed: 'l', budgetBand: 'b' });
  const { prompts: [prompt] } = await ask(true, null, { mission: long, locationServed: long, budgetBand: long });
  assertEquals(prompt.length - short.length, 4000 + 300 + 50 - 3);
});

Deno.test("grants are searched by the words of their purpose", async () => {
  assertEquals((await ask(true, null)).searches, ['fts(simple).after <-> school:*']);
  assertEquals((await ask(false, null)).searches, ['fts(simple).robotic:*', 'fts(simple).tutor:*']);
});

Deno.test('only grants in the state served are searched', async () => {
  for (const [locationServed, state] of [['Boston, ma', 'eq.MA'], ['Massachusetts', 'eq.MA'], ['', null]]) {
    assertEquals((await ask(true, null, { mission: 'robotics tutoring', locationServed })).states, [state]);
  }
});

Deno.test('only organizations are suggested', async () => {
  assertEquals((await ask(true, null)).answer.peers, ['Robot Tutors']);
});
