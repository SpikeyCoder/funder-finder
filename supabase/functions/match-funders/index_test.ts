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

/** Posts to the function. `answer` gives the rows for each request (null: none), `organizations` what ProPublica finds. */
async function post(
  body: unknown,
  answer: (url: string) => unknown[] | null | Promise<unknown[] | null>,
  organizations: unknown[] = [],
) {
  const real = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = decodeURIComponent(input instanceof Request ? input.url : String(input)).replaceAll('+', ' ');
    requests.push(url);
    if (url.includes('/rpc/check_rate_limit')) return Response.json(true);
    if (url.includes('/search.json')) return Response.json({ organizations });
    return Response.json(await answer(url) ?? []);
  }) as typeof fetch;
  try {
    const res = await handler(new Request('http://fn.test', { method: 'POST', body: JSON.stringify(body) }));
    assertEquals(res.status, 200);
    return { requests, results: (await res.json()).results };
  } finally {
    globalThis.fetch = real;
  }
}

Deno.test('only organizations are taken as peers', async () => {
  const { requests } = await post({ mission: 'robotics tutoring' }, (url) =>
    url.includes('purpose_text=ilike')
      ? ['Individuals (aggregate)', 'Robot Tutors'].map((grantee_name) => ({ grantee_name }))
      : null);
  // Each peer is looked up by its name.
  assert(requests.some((url) => url.includes('grantee_words=fts(simple).(robot:* & tutors:*) |')), requests.join('\n'));
  assertEquals(requests.filter((url) => /aggregate/i.test(url)), []);
});

Deno.test('the funders of a peer are found by its EIN and by its name', async () => {
  const grant = (foundation_id: string, grantee_name: string, grantee_ein: string | null = null) =>
    ({ id: `grant-${foundation_id}`, foundation_id, grant_year: 2025, grant_amount: 100, grantee_name, grantee_ein });
  const ids = ['by-ein', 'by-name', 'joined', 'other-order'];
  let nameSearched!: () => void;
  const nameSearch = new Promise<void>((resolve) => { nameSearched = resolve; });
  const { results } = await post({ peerNonprofits: ['Robot Tutors'] }, async (url) => {
    if (url.includes('grantee_words=')) {
      nameSearched();
      return [grant('by-name', 'ROBOT TUTORS OF OHIO'), grant('joined', 'RobotTutors'), grant('other-order', 'Tutors of Robot Kids')];
    }
    if (url.includes('grantee_ein=in.')) {
      // Answered only once the name search is under way: they run together.
      await nameSearch;
      return [grant('by-ein', 'RT Inc', '123456789')];
    }
    if (url.includes('/funders?')) return ids.map((id) => ({ id, name: id, type: 'foundation' }));
    if (url.includes('/foundation_filings?')) return ids.map((foundation_id) => ({ foundation_id }));
    return null;
  }, [{ ein: 123456789, name: 'Robot Tutors', city: 'Dayton', state: 'OH' }]);
  assertEquals(results.map((row: { id: string }) => row.id).sort(), ['by-ein', 'by-name', 'joined']);
});
