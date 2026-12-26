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
  answer: (url: string, body: string) => unknown[] | null | Promise<unknown[] | null>,
  organizations: unknown[] = [],
) {
  const real = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = decodeURIComponent(input instanceof Request ? input.url : String(input)).replaceAll('+', ' ');
    const sent = String(init?.body ?? '');
    requests.push(`${url} ${sent}`);
    if (url.includes('/rpc/check_rate_limit')) return Response.json(true);
    if (url.includes('/search.json')) return Response.json({ organizations });
    return Response.json(await answer(url, sent) ?? []);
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
  assert(requests.some((url) => url.includes('/rpc/peer_grants') && url.includes('(robot:* & (tutors:* | tutor & s)) |')), requests.join('\n'));
  assertEquals(requests.filter((url) => /aggregate/i.test(url)), []);
});

Deno.test('the funders of a peer are found by its EIN and by its name', async () => {
  const grant = (foundation_id: string, grantee_name: string, grantee_ein: string | null = null) =>
    ({ id: `grant-${foundation_id}`, foundation_id, grant_year: 2025, grant_amount: 100, grantee_name, grantee_ein });
  const ids = ['by-ein', 'by-name', 'joined', 'other-order'];
  let nameSearched!: () => void;
  const nameSearch = new Promise<void>((resolve) => { nameSearched = resolve; });
  const { results } = await post({ peerNonprofits: ['Robot Tutors'] }, async (url, body) => {
    if (body.includes('_words')) {
      nameSearched();
      return [grant('by-name', 'ROBOT TUTORS OF OHIO'), grant('joined', 'RobotTutors'), grant('other-order', 'Tutors of Robot Kids')];
    }
    if (body.includes('_eins')) {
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

Deno.test('a peer with thousands of grants keeps every funder', async () => {
  const COUNT = 5000;
  const { requests, results } = await post({ peerNonprofits: ['Robot Tutors'] }, (url, body) => {
    if (body.includes('_words')) {
      return Array.from({ length: COUNT }, (_, i) => ({
        id: `grant-${i}`, foundation_id: `f${i}`, grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', grantee_ein: null,
      }));
    }
    const ids = [...url.matchAll(/"(f\d+)"/g)].map((m) => m[1]);
    if (url.includes('/funders?')) return ids.map((id) => ({ id, name: id, type: 'foundation' }));
    if (url.includes('/foundation_filings?')) return ids.map((foundation_id) => ({ foundation_id }));
    return null;
  });
  assertEquals(results.length, COUNT);
  // The table itself gives 1,000 rows at most, whatever limit is asked for.
  assertEquals(requests.filter((url) => url.includes('/foundation_grants?')), []);
});

Deno.test('names match with and without an apostrophe', async () => {
  const names: Record<string, string> = { a: "Robot Children's Lab", b: 'ROBOT CHILDREN S LAB', c: 'Robot Childrens Lab', d: 'Robot Kids Lab' };
  const { requests, results } = await post({ peerNonprofits: ["Robot Children's Lab"] }, (url, body) => {
    if (body.includes('_words')) {
      return Object.entries(names).map(([foundation_id, grantee_name], i) => ({
        id: `grant-${i}`, foundation_id, grant_year: 2025, grant_amount: 100, grantee_name, grantee_ein: null,
      }));
    }
    if (url.includes('/funders?')) return Object.keys(names).map((id) => ({ id, name: id, type: 'foundation' }));
    if (url.includes('/foundation_filings?')) return Object.keys(names).map((foundation_id) => ({ foundation_id }));
    return null;
  }, [
    { ein: 987654321, name: 'Robot Lab', city: 'Boise', state: 'ID' },
    { ein: 123456789, name: 'Robot Childrens Lab', city: 'Dayton', state: 'OH' },
  ]);
  assert(requests.some((url) => url.includes('children & s') && url.includes('"_state":"OH"')), requests.join('\n'));
  assertEquals(results.map((row: { id: string }) => row.id).sort(), ['a', 'b', 'c']);
});

Deno.test('an initial S does not count against an organization', async () => {
  const { requests } = await post({ peerNonprofits: ['James McRobot Lab'] }, () => null, [
    { ein: 987654321, name: 'McRobot Lab', city: 'Boise', state: 'ID' },
    { ein: 123456789, name: 'James S McRobot Lab', city: 'Dayton', state: 'OH' },
  ]);
  assert(requests.some((url) => url.includes('"_eins":["123456789"]')), requests.join('\n'));
});
