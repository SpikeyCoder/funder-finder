// Run: deno test --allow-env supabase/functions/match-funders
import { assert, assertEquals } from 'jsr:@std/assert@1';

Deno.env.set('SUPABASE_URL', 'http://db.test');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-test');

let handler!: (req: Request) => Promise<Response>;
const realServe = Deno.serve;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; };
await import('./index.ts');
// deno-lint-ignore no-explicit-any
(Deno as any).serve = realServe;

Deno.test('only organizations are taken as peers', async () => {
  const real = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = decodeURIComponent(input instanceof Request ? input.url : String(input)).replaceAll('+', ' ');
    requests.push(url);
    if (url.includes('/rpc/check_rate_limit')) return Promise.resolve(Response.json(true));
    if (url.includes('purpose_text=ilike')) {
      return Promise.resolve(Response.json(['Individuals (aggregate)', 'Robot Tutors'].map((grantee_name) => ({ grantee_name }))));
    }
    return Promise.resolve(Response.json([]));
  }) as typeof fetch;
  try {
    const res = await handler(new Request('http://fn.test', { method: 'POST', body: JSON.stringify({ mission: 'robotics tutoring' }) }));
    assertEquals(res.status, 200);
    await res.body?.cancel();
  } finally {
    globalThis.fetch = real;
  }
  // Each peer is looked up by its name.
  assert(requests.some((url) => /robot.tutors/i.test(url)), requests.join('\n'));
  assertEquals(requests.filter((url) => /aggregate/i.test(url)), []);
});
