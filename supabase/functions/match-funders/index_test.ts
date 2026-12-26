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

Deno.test('the funders of a large result are read some at a time', async () => {
  const ids = Array.from({ length: 6000 }, (_, i) => `funder-${i}`);
  const wanted = (url: string) => [...url.matchAll(/"(funder-\d+)"/g)].map((match) => match[1]);
  let open = 0, most = 0;
  const { results } = await post({ peerNonprofits: ['Robot Tutors'] }, async (url, body) => {
    if (body.includes('_words')) {
      return ids.map((id) => ({ id: `grant-${id}`, foundation_id: id, grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors' }));
    }
    if (!/\/(funders|foundation_filings)\?/.test(url) || !wanted(url).length) return null;
    most = Math.max(most, ++open);
    await new Promise((resolve) => setTimeout(resolve, 1));
    open--;
    return wanted(url).map((id) => url.includes('/funders?') ? { id, name: id, type: 'foundation' } : { foundation_id: id });
  });
  assertEquals(results.length, ids.length);
  assert(most <= 32, `${most} at once`);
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

Deno.test('a peer is the organization with its name that has the most grants', async () => {
  const funded = [
    { ein: '113456789', name: "ROBOT CHILDREN'S MUSEUM", state: 'MA', grant_count: 900 },
    { ein: '223456789', name: "ROBOT CHILDREN'S HOSPITAL", state: 'MA', grant_count: 500 },
    { ein: '333456789', name: 'Robot Childrens Hospital', state: 'NY', grant_count: 2 },
  ];
  const { requests } = await post({ peerNonprofits: ["Robot Children's Hospital"] }, (url) =>
    url.includes('/org_search?') ? funded : null, [{ ein: 333456789, name: 'Robot Childrens Hospital', city: 'Troy', state: 'NY' }]);
  assert(requests.some((url) => url.includes('&grant_count=gt.0&match_name=match.\\mrobot.*children.*hospital')), requests.join('\n'));
  assert(requests.some((url) => url.includes('"_eins":["223456789"]')), requests.join('\n'));
  assert(requests.some((url) => url.includes('"_state":"MA"')), requests.join('\n'));
});

Deno.test('a peer near the project is preferred to one with somewhat more grants', async () => {
  const { requests } = await post({ peerNonprofits: ['Robot Tutors'], locationServed: 'Seattle, WA' }, (url) =>
    url.includes('/org_search?')
      ? [{ ein: '113456789', name: 'Robot Tutors', state: 'OH', grant_count: 50 }, { ein: '223456789', name: 'Robot Tutors', state: 'WA', grant_count: 5 }]
      : null);
  assert(requests.some((url) => url.includes('"_eins":["223456789"]')), requests.join('\n'));
});

Deno.test('a peer that no organization is close to is looked up as typed', async () => {
  const { requests } = await post({ peerNonprofits: ['Robot Tutors Dayton'] }, (url) =>
    url.includes('/org_search?') ? [
      { ein: '113456789', name: 'Robot Tutors Toledo', state: 'OH', grant_count: 900 },
      { ein: '223456789', name: 'Robot Tutors in Greater Dayton', state: 'OH', grant_count: 900 },
    ] : null,
  [{ ein: 223456789, name: 'Dayton Zoo', city: 'Dayton', state: 'OH' }]);
  assertEquals(requests.filter((url) => url.includes('_eins')), []);
  assert(requests.some((url) => url.includes('robot:*') && url.includes('dayton:*') && url.includes('"_state":null')), requests.join('\n'));
});

Deno.test('the EIN of a peer keeps the zeros it starts with', async () => {
  const { requests } = await post({ peerNonprofits: ['RobotTutors'] }, () => null, [
    { ein: 42774441, name: 'RobotTutors Inc', city: 'Boston', state: 'MA' },
  ]);
  assert(requests.some((url) => url.includes('"_eins":["042774441"]')), requests.join('\n'));
});

for (const [what, typed, funded] of [
  ['is found by an acronym with dots', 'R.O.B.O. Dayton', [
    { ein: '113456789', name: 'Dayton Foundation', state: 'OH', grant_count: 900 },
    { ein: '223456789', name: 'ROBO DAYTON', state: 'OH', grant_count: 5 },
  ]],
  ['is the foundation if one was typed', 'Robot Hospital Foundation', [
    { ein: '113456789', name: 'Robot Hospital', state: 'OH', grant_count: 900 },
    { ein: '223456789', name: 'Robot Hospital Foundation Inc', state: 'OH', grant_count: 20 },
  ]],
  ['is not a row of grants without a real EIN', 'Robot Tutors', [
    { ein: '000000000', name: 'Robot Tutors', state: 'MA', grant_count: 900 },
    { ein: '223456789', name: 'Robot Tutors', state: 'NY', grant_count: 5 },
  ]],
  ['may offer services or a service', 'Robot Family Services', [
    { ein: '113456789', name: 'Robot Family Services', state: 'MA', grant_count: 3 },
    { ein: '223456789', name: 'Robot Family Service', state: 'NY', grant_count: 90 },
  ]],
  ['may be written with & or in full', 'Robots and Tutors of the Bay', [
    { ein: '113456789', name: 'ROBOTS AND TUTORS OF THE BAY', state: 'MA', grant_count: 3 },
    { ein: '223456789', name: 'ROBOTS & TUTORS OF THE BAY INCORPORATED', state: 'NY', grant_count: 9 },
  ]],
  ['is found with its Mc apart', 'McRobot House', [
    { ein: '223456789', name: 'MCROBOT HOUSE CHARITIES', state: 'NY', grant_count: 5 },
  ]],
  ["is found without the apostrophe of its name", "O'Robot House", [
    { ein: '113456789', name: 'ROBOT HOUSE', state: 'NY', grant_count: 900 },
    { ein: '223456789', name: 'OROBOT HOUSE', state: 'NY', grant_count: 5 },
  ]],
] as const) {
  Deno.test(`a peer ${what}`, async () => {
    const { requests } = await post({ peerNonprofits: [typed] }, (url) => {
      const pattern = url.match(/match_name=match\.\\m([^&]*)/)?.[1];
      // match_name has no apostrophes or dots, and initials are together.
      return pattern ? funded.filter(({ name }) => new RegExp(`\\b${pattern}`).test(name.toLowerCase().replace('&', 'and'))) : null;
    });
    assert(requests.some((url) => url.includes('"_eins":["223456789"]')), requests.join('\n'));
  });
}

Deno.test('a peer listed with its initials apart is looked up as typed', async () => {
  const { requests } = await post({ peerNonprofits: ['ROBO of Dayton'] }, (url) =>
    url.includes('/org_search?') ? [{ ein: '223456789', name: 'R O B O OF DAYTON', state: 'OH', grant_count: 9 }] : null);
  assert(requests.some((url) => url.includes('"_eins":["223456789"]')), requests.join('\n'));
  assert(requests.some((url) => url.includes('(robo:* & of & dayton:*)')), requests.join('\n'));
});

Deno.test('a peer with "and" in its name also has the grants written with "&"', async () => {
  const { results } = await post({ peerNonprofits: ['Robots and Tutors'] }, (url, body) => {
    if (body.includes('_words')) {
      return [{ id: 'g', foundation_id: 'f', grant_year: 2025, grant_amount: 100, grantee_name: 'ROBOTS & TUTORS', grantee_ein: null }];
    }
    if (url.includes('/funders?')) return [{ id: 'f', name: 'f', type: 'foundation' }];
    if (url.includes('/foundation_filings?')) return [{ foundation_id: 'f' }];
    return null;
  });
  assertEquals(results.map((row: { id: string }) => row.id), ['f']);
});
