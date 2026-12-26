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

/** These grants as peer_grants_short gives them. */
// deno-lint-ignore no-explicit-any
function short(rows: any[], details: boolean) {
  const grantees = [...new Map(rows.map((g) => [`${g.grantee_name}|${g.grantee_ein}`, [g.grantee_name, g.grantee_ein ?? null]])).entries()];
  const places = new Map(grantees.map(([key], i) => [key, i]));
  return {
    grantees: grantees.map(([, grantee]) => grantee),
    grants: rows.map((g) => [
      g.id, g.foundation_id, g.grant_year, g.grant_amount, places.get(`${g.grantee_name}|${g.grantee_ein}`),
      g.mission_signal_text || g.ntee_code ? 1 : 0, ...(details ? [g.purpose_text ?? null, g.ntee_code ?? null] : []),
    ]),
  };
}

/** Posts to the function. `answer` gives the rows for each request (null: none), `organizations` what ProPublica finds. A funder has a parsed filing unless its row says otherwise. */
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
    const rows = await answer(url, sent) ?? [];
    if (url.includes('/rpc/peer_grants_short')) return Response.json(short(rows, JSON.parse(sent)._details));
    return Response.json(url.includes('foundation_filings(') ? rows.map((row) => ({ foundation_filings: [{}], ...row as object })) : rows);
  }) as typeof fetch;
  try {
    const res = await handler(new Request('http://fn.test', { method: 'POST', body: JSON.stringify(body) }));
    assertEquals(res.status, 200);
    const { results, more } = await res.json();
    return { requests, results, more };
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
    return null;
  }, [{ ein: 123456789, name: 'Robot Tutors', city: 'Dayton', state: 'OH' }]);
  assertEquals(results.map((row: { id: string }) => row.id).sort(), ['by-ein', 'by-name', 'joined']);
});

Deno.test('the purpose of the grants is read only to leave some out', async () => {
  const grants = [
    { id: 'a', foundation_id: 'a', grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', purpose_text: 'Museum exhibits', ntee_code: 'B90' },
    { id: 'b', foundation_id: 'b', grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', purpose_text: 'After school', ntee_code: null },
  ];
  const search = async (body: Record<string, unknown>) => {
    const { requests, results } = await post({ peerNonprofits: ['Robot Tutors'], ...body }, (url, sent) => {
      if (sent.includes('_words')) return grants;
      return url.includes('/funders?') ? grants.map(({ id }) => ({ id, name: id, type: 'foundation' })) : null;
    });
    return {
      details: requests.filter((url) => url.includes('_words')).map((url) => url.includes('"_details":true')),
      reasons: Object.fromEntries(results.map((row: { id: string; similar_past_grantees: { match_reasons: string[] }[] }) =>
        [row.id, row.similar_past_grantees[0].match_reasons[1]])),
    };
  };
  assertEquals(await search({}), {
    details: [false], reasons: { a: 'Mission/category evidence available', b: 'Matched from 990 grantee history' },
  });
  assertEquals(await search({ keywords: ['-museum', '-exhibits'] }), { details: [true], reasons: { b: 'Matched from 990 grantee history' } });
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
    return null;
  });
  assertEquals(results.length, COUNT);
  // The table itself gives 1,000 rows at most, whatever limit is asked for.
  assertEquals(requests.filter((url) => url.includes('/foundation_grants?')), []);
});

Deno.test('the funders of a large result are read some at a time', async () => {
  const ids = Array.from({ length: 4500 }, (_, i) => `funder-${i}`);
  const wanted = (url: string) => [...url.matchAll(/"(funder-\d+)"/g)].map((match) => match[1]);
  let open = 0, most = 0;
  const { requests, results } = await post({ peerNonprofits: ['Robot Tutors'] }, async (url, body) => {
    if (body.includes('_words')) {
      return ids.map((id) => ({ id: `grant-${id}`, foundation_id: id, grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors' }));
    }
    if (!url.includes('/funders?') || !wanted(url).length) return null;
    most = Math.max(most, ++open);
    await new Promise((resolve) => setTimeout(resolve, 1));
    open--;
    return wanted(url).map((id) => ({ id, name: id, type: 'foundation' }));
  });
  assertEquals(results.length, ids.length);
  assert(most <= 16, `${most} at once`);
  // Each request takes computing time, of which there is little.
  const lookups = requests.filter((url) => url.includes('"funder-'));
  assert(lookups.length <= 20, `${lookups.length} requests`);
  assert(lookups.every((url) => encodeURI(url).length < 8000));
});

Deno.test('a funder without a parsed filing is left out', async () => {
  const { requests, results } = await post({ peerNonprofits: ['Robot Tutors'] }, (url, body) => {
    if (body.includes('_words')) {
      return ['a', 'b'].map((id) => ({ id, foundation_id: id, grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', grantee_ein: null }));
    }
    return url.includes('/funders?') ? [{ id: 'a', name: 'a', type: 'foundation' }, { id: 'b', name: 'b', type: 'foundation', foundation_filings: [] }] : null;
  });
  assert(requests.some((url) => url.includes('foundation_filings.parse_status=eq.parsed')));
  assertEquals(results.map((row: { id: string }) => row.id), ['a']);
  assertEquals('foundation_filings' in results[0], false);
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

/** 30 organizations whose names start with `name`, in 15 states, and any `others`. */
const sharing = (name: string, others: unknown[] = []) => [
  ...Array.from({ length: 30 }, (_, i) => ({
    ein: String(210000001 + i), name: `${name} of Town ${i}`, state: 'AK AL AR AZ CA CO CT DE FL GA HI IA ID IL IN'.split(' ')[i % 15], grant_count: 10,
  })),
  { ein: '110000001', name: `Greater Ohio ${name}`, state: 'OH', grant_count: 9 },
  ...others,
];

/** The searches for grants to a peer when these organizations are found. */
async function grantSearches(peer: string, funded: unknown[], more = {}) {
  const { requests } = await post({ peerNonprofits: [peer], ...more }, (url) => url.includes('/org_search?') ? funded : null);
  const searches = requests.filter((url) => url.includes('/rpc/peer_grants')).map((url) => JSON.parse(url.slice(url.indexOf('{'))));
  return {
    eins: searches.flatMap((search) => search._eins ?? []).sort(),
    names: searches.filter((search) => search._words).map((search) => search._state),
  };
}

Deno.test('a name that many local organizations share stands for all of them', async () => {
  const small = { ein: '110000002', name: 'Robot Tutors Inc', state: 'OH', grant_count: 20 };
  const { eins, names } = await grantSearches('Robot Tutors', sharing('Robot Tutors', [small]));
  assertEquals(eins, [small.ein, ...sharing('').slice(0, 30).map((org) => (org as { ein: string }).ein)]);
  assertEquals(names, ['OH', null]);
});

Deno.test('a shared name stands for those in the state of the project', async () => {
  const { eins, names } = await grantSearches('Robot Tutors', sharing('Robot Tutors'), { locationServed: 'Denver, CO' });
  assertEquals(eins, ['210000006', '210000021']);
  assertEquals(names, ['CO']);
  // None of them is in Wyoming.
  const elsewhere = await grantSearches('Robot Tutors', sharing('Robot Tutors'), { locationServed: 'Cheyenne, WY' });
  assertEquals([elsewhere.eins.length, elsewhere.names], [30, ['WY', null]]);
});

Deno.test('a shared name of one word is not looked for in the whole country', async () => {
  const funded = sharing('Robots', [{ ein: '110000002', name: 'Robots', state: 'OH', grant_count: 20 }]);
  const { eins, names } = await grantSearches('Robots', funded);
  assertEquals([eins.length, names], [31, ['OH']]);
  assertEquals((await grantSearches('Robots', funded, { locationServed: 'Denver, CO' })).names, ['CO']);
});

Deno.test('a shared name of one word and "Inc" is looked for with it', async () => {
  const chapters = sharing('Robots Incorporated', [{ ein: '110000002', name: 'Robots Incorporated', state: 'OH', grant_count: 20 }]);
  const clubs = Array.from({ length: 200 }, (_, i) => ({ ein: String(310000000 + i), name: `Boys and Robots Club ${i} Inc`, state: 'OH', grant_count: 90 }));
  for (const typed of ['Robots Inc', 'Robots, Inc.', 'Robots Incorporated']) {
    const grants = ['Robots Inc of Ohio', "Robot's Incorporated", 'Boys and Robots Club Inc', 'Robots Including All', 'School for Robots Inc']
      .map((grantee_name, i) => ({ id: `${i}`, foundation_id: `funder-${i}`, grant_year: 2025, grant_amount: 100, grantee_name, grantee_ein: null }));
    const { requests, results } = await post({ peerNonprofits: [typed] }, (url, body) => {
      if (url.includes('/org_search?')) return url.includes('inc(orporated)?') ? chapters : clubs;
      if (body.includes('_words')) return grants;
      if (url.includes('/funders?')) return grants.map(({ foundation_id: id }) => ({ id, name: id, type: 'foundation' }));
      return null;
    });
    const searches = requests.filter((url) => url.includes('/rpc/peer_grants')).map((url) => JSON.parse(url.slice(url.indexOf('{'))));
    assertEquals(searches.flatMap((search) => search._eins ?? []).filter((ein) => ein.startsWith('3')), []);
    assertEquals(searches.flatMap((search) => search._eins ?? []).length, 31);
    assertEquals(searches.filter((search) => search._words).map((search) => [search._words, search._state]),
      ['OH', null].map((state) => ['((robots | (robot <-> s)) <-> (inc | incorporated)) | robotsinc', state]));
    assertEquals(results.map((row: { id: string }) => row.id).sort(), ['funder-0', 'funder-1']);
  }
});

Deno.test('a name with "Inc" is still shared if the lookup without it fails', async () => {
  const { requests } = await post({ peerNonprofits: ['Robots Inc'] }, (url) => {
    if (!url.includes('/org_search?')) return null;
    if (!url.includes('inc(orporated)?')) throw new Error('timed out');
    return sharing('Robots Inc');
  });
  assert(requests.some((url) => url.includes('((robots | (robot <-> s)) <-> (inc | incorporated)) | robotsinc')), requests.join('\n'));
});

Deno.test('a shared name with "Inc" takes nothing from another shared name', async () => {
  const tutors = sharing('Robot Tutors', Array.from({ length: 170 }, (_, i) => ({ ein: String(410000000 + i), name: `Robot Tutors of City ${i}`, state: 'OH', grant_count: 1 })));
  const gears = (sharing('Gears Inc') as Array<{ ein: string }>).map((org) => ({ ...org, ein: `5${org.ein.slice(1)}` }));
  const searches = async (peers: string[]) => {
    const { requests } = await post({ peerNonprofits: peers }, (url) =>
      !url.includes('/org_search?') ? null : url.includes('tutor') ? tutors : gears);
    return requests.filter((url) => url.includes('/rpc/peer_grants')).map((url) => JSON.parse(url.slice(url.indexOf('{'))));
  };
  const everywhere = (all: Array<{ _words?: string; _state?: string }>) => all.filter((search) => search._words && !search._state).map((search) => search._words);
  const tutorEins = (all: Array<{ _eins?: string[] }>) => all.flatMap((search) => search._eins ?? []).filter((ein) => !ein.startsWith('5')).sort();
  const alone = await searches(['Robot Tutors']);
  const both = await searches(['Gears Inc', 'Robot Tutors']);
  assertEquals(everywhere(alone).length, 1);
  assertEquals(everywhere(both).length, 2);
  assert(everywhere(both).includes(everywhere(alone)[0]));
  assertEquals(tutorEins(both), tutorEins(alone));
});

Deno.test('one organization typed with "Inc" is found without it', async () => {
  const { eins, names } = await grantSearches('Robots Inc', [{ ein: '110000002', name: 'Robots', state: 'OH', grant_count: 20 }]);
  assertEquals([eins, names], [['110000002'], ['OH']]);
});

Deno.test('a shared name with very many grants is not looked for in the whole country', async () => {
  const one = { ein: '110000002', name: 'Robot Tutors', state: 'OH', grant_count: 20 };
  const many = { ein: '110000003', name: 'Robot Tutors of Ohio', state: 'OH', grant_count: 8000 };
  const { eins, names } = await grantSearches('Robot Tutors', sharing('Robot Tutors', [one, many]));
  assertEquals([eins.length, names], [32, ['OH']]);
});

Deno.test('a shared name typed with dots is looked for without them', async () => {
  const { requests } = await post({ peerNonprofits: ['R.T.A. Post'] }, (url) => url.includes('/org_search?') ? sharing('RTA Post') : null);
  assert(requests.some((url) => url.includes('"_words":"(rta:* & post:*)')), requests.join('\n'));
  // Of initials only.
  assertEquals((await grantSearches('R.T.A.', sharing('RTA'))).eins.length, 30);
  assertEquals(await grantSearches('R.T.A.', []), { eins: [], names: [null] });
});

Deno.test('a shared name typed with an apostrophe does not find longer words', async () => {
  const { requests } = await post({ peerNonprofits: ["St. Robot's"] }, (url) => url.includes('/org_search?') ? sharing('St Robots') : null);
  assert(requests.some((url) => url.includes('"_words":"(st & (robots:* | robot & s))')), requests.join('\n'));
});

Deno.test('up to three shared names keep their organizations, and more divide them', async () => {
  const names = ['Robot Tutors', 'Robot Clubs', 'Robot Labs', 'Robot Camps'];
  const counts = async (peers: string[]) => {
    const { requests } = await post({ peerNonprofits: peers }, (url) => {
      const n = names.findIndex((name) => url.includes(name.toLowerCase().slice(6, -1)));
      return !url.includes('/org_search?') ? null : Array.from({ length: 199 }, (_, i) =>
        ({ ein: String((n + 2) * 100000000 + i + 1), name: `${names[n]} of Town ${i}`, state: `${'ABCDEFGHIJKL'[i % 12]}A`, grant_count: 10 }));
    });
    const eins = requests.flatMap((url) => JSON.parse(url.match(/"_eins":(\[[^\]]*\])/)?.[1] ?? '[]'));
    return peers.map((_, n) => eins.filter((ein) => ein.startsWith(String(n + 2))).length);
  };
  assertEquals(await counts(names.slice(0, 3)), [199, 199, 199]);
  assertEquals(await counts(names), [150, 150, 150, 150]);
});

Deno.test('a peer beside a shared name is looked for with one of its organizations', async () => {
  const { requests } = await post({ peerNonprofits: ['Robot Tutors', 'Little Lab'] }, (url) =>
    !url.includes('/org_search?') ? null
      : url.includes('tutor') ? sharing('Robot Tutors') : [{ ein: '510000001', name: 'Little Lab', state: 'OH', grant_count: 5 }]);
  const searches = requests.filter((url) => url.includes('"_eins"')).map((url) => JSON.parse(url.slice(url.indexOf('{')))._eins);
  // With one of the shared name, as if it were the only one.
  assertEquals(searches.map((eins) => [eins.includes('510000001'), eins.length]), [[true, 2], [false, 20], [false, 9]]);
});

Deno.test('the rest of a shared name waits for the other searches, and the whole country for all', async () => {
  const running: number[] = [];
  let ended = 0;
  let now = 0;
  const funded = Array.from({ length: 200 }, (_, i) =>
    ({ ein: String(210000000 + i), name: `Robot Tutors of Town ${i}`, state: `${'ABCDEFGHIJKL'[i % 12]}A`, grant_count: 10 }));
  funded.push({ ein: '110000002', name: 'Robot Tutors', state: 'OH', grant_count: 20 });
  const endedAtStart: number[] = [];
  let last = '';
  await post({ peerNonprofits: ['Robot Tutors', 'Little Lab'] }, async (url, body) => {
    if (url.includes('/org_search?')) return url.includes('tutor') ? funded : [{ ein: '510000001', name: 'Little Lab', state: 'OH', grant_count: 5 }];
    if (!url.includes('/rpc/peer_grants')) return null;
    endedAtStart.push(ended);
    last = body;
    running.push(now += 1);
    await new Promise((done) => setTimeout(done, 5));
    now -= 1;
    ended += 1;
    return null;
  });
  // First one organization of each, and each name in one state.
  assertEquals(endedAtStart.slice(0, 3), [0, 0, 0]);
  assert(endedAtStart.slice(3).every((count) => count >= 3), endedAtStart.join());
  assertEquals([running.length, Math.max(...running.slice(3))], [14, 4]);
  assertEquals([endedAtStart[13], last.includes('"_state":null')], [13, true]);
});

/** "Robot Tutors" or "Robot Clubs", both shared, as `url` asks. */
const twoSharedNames = (url: string) => {
  const name = url.includes('tutor') ? 'Robot Tutors' : 'Robot Clubs';
  return sharing(name, [{ ein: '110000002', name, state: 'OH', grant_count: 20 }]);
};
const everyStateSearches = (requests: string[]) => requests.filter((url) => url.includes('"_words"') && url.includes('"_state":null'));

Deno.test('two shared names are both looked for in every state, one at a time', async () => {
  let running = 0;
  let most = 0;
  const { requests } = await post({ peerNonprofits: ['Robot Tutors', 'Robot Clubs'] }, async (url, body) => {
    if (url.includes('/org_search?')) return twoSharedNames(url);
    if (!body.includes('"_state":null')) return null;
    most = Math.max(most, running += 1);
    await new Promise((done) => setTimeout(done, 5));
    running -= 1;
    return null;
  });
  assertEquals(everyStateSearches(requests).map((url) => url.includes('tutors:*')), [true, false]);
  assertEquals(most, 1);
});

Deno.test('a search of every state that takes too long is tried once more, after the others', async () => {
  const { requests } = await post({ peerNonprofits: ['Robot Tutors', 'Robot Clubs'] }, (url, body) => {
    if (url.includes('/org_search?')) return twoSharedNames(url);
    if (body.includes('"_state":null') && body.includes('tutors:*')) throw new Error('canceling statement due to statement timeout');
    return null;
  });
  assertEquals(everyStateSearches(requests).map((url) => url.includes('tutors:*')), [true, false, true]);
});

Deno.test('the organizations of a shared name are looked for after another has filled the room', async () => {
  // Those of the clubs start with 6 and 7.
  const orgs = (url: string) => (twoSharedNames(url) as Array<{ ein: string }>)
    .map((org) => url.includes('tutor') ? org : { ...org, ein: String(Number(org.ein) + 500000000) });
  const { requests } = await post({ peerNonprofits: ['Robot Tutors', 'Robot Clubs'] }, (url, body) => {
    if (url.includes('/org_search?')) return orgs(url);
    if (!body.includes('"_eins"')) return null;
    return Array.from({ length: 41000 }, (_, i) => ({ id: `${i}`, foundation_id: 'one', grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', grantee_ein: null }));
  });
  const eins = requests.flatMap((url) => JSON.parse(url.match(/"_eins":(\[[^\]]*\])/)?.[1] ?? '[]'));
  assertEquals(eins.filter((ein) => /^[67]/.test(ein)).length, 31);
});

for (const [what, lateFrom] of [['once one has run', '"_state":null'], ['but the first', '"_eins"']]) {
  Deno.test(`no search of every state starts late in a request, ${what}`, async () => {
    const realNow = Date.now;
    let late = 0;
    Date.now = () => realNow() + late;
    try {
      const { requests } = await post({ peerNonprofits: ['Robot Tutors', 'Robot Clubs'] }, (url, body) => {
        if (url.includes('/org_search?')) return twoSharedNames(url);
        if (body.includes(lateFrom)) late = 31_000;
        return null;
      });
      assertEquals(everyStateSearches(requests).length, 1);
    } finally {
      Date.now = realNow;
    }
  });
}

Deno.test('shared names with very many grants have as many each, and every funder', async () => {
  const grants = (name: string) => Array.from({ length: 30000 }, (_, i) => ({
    // The oldest are of funders with no other.
    id: `${name}-${i}`, foundation_id: `${name}-${i < 29990 ? i % 10 : i}`, grant_year: i < 29990 ? 2025 : 2021, grant_amount: 100, grantee_name: name, grantee_ein: null,
  }));
  const { requests, results } = await post({ peerNonprofits: ['Robot Tutors', 'Robot Clubs'] }, (url, body) => {
    if (url.includes('/org_search?')) return twoSharedNames(url);
    if (body.includes('"_state":null')) return grants(body.includes('tutors:*') ? 'Robot Tutors' : 'Robot Clubs');
    const ids = [...new Set([...url.matchAll(/"(Robot (?:Tutors|Clubs)-\d+)"/g)].map((match) => match[1]))];
    if (url.includes('/funders?')) return ids.map((id) => ({ id, name: id, type: 'foundation' }));
    return null;
  });
  assertEquals(everyStateSearches(requests).every((url) => url.includes('"_max":40000')), true);
  assertEquals(results.length, 40);
  const grantsFor = (name: string) => results.filter((row: { id: string }) => row.id.startsWith(name))
    .reduce((sum: number, row: { peer_match_count: number }) => sum + row.peer_match_count, 0);
  assertEquals([grantsFor('Robot Tutors'), grantsFor('Robot Clubs')], [20010, 20000]);
});

Deno.test('a funder of two names counts for both when there is no more room', async () => {
  const { results } = await post({ peerNonprofits: ['Robot Tutors', 'Robot Clubs'] }, (url, body) => {
    if (url.includes('/org_search?')) return twoSharedNames(url);
    if (body.includes('"_state":null')) {
      const name = body.includes('tutors:*') ? 'Robot Tutors' : 'Robot Clubs';
      const count = name === 'Robot Tutors' ? 3 : 30000;
      // The last grant to the clubs is of the funder of the tutors.
      return Array.from({ length: count }, (_, i) => ({ id: `${name}-${i}`, foundation_id: count === 3 || i === count - 1 ? 'both' : 'clubs',
        grant_year: 2025, grant_amount: 100, grantee_name: name, grantee_ein: null }));
    }
    if (body.includes('"_eins"')) {
      return Array.from({ length: 20000 }, (_, i) => ({ id: `${i}`, foundation_id: 'other', grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', grantee_ein: null }));
    }
    const ids = ['both', 'clubs', 'other'].filter((id) => url.includes(`"${id}"`));
    if (url.includes('/funders?')) return ids.map((id) => ({ id, name: id, type: 'foundation' }));
    return null;
  });
  assertEquals(results.find((row: { id: string }) => row.id === 'both')?.peer_coverage_count, 2);
});

Deno.test('a peer with few grants keeps them beside one with very many', async () => {
  const grants = (count: number, name: string) => Array.from({ length: count }, (_, i) => ({
    id: `${name}-${i}`, foundation_id: `${name}-${i % 50}`, grant_year: 2025, grant_amount: 100, grantee_name: name, grantee_ein: null,
  }));
  const { results } = await post({ peerNonprofits: ['Robot Tutors', 'Little Lab'] }, (url, body) => {
    if (body.includes('robot:*')) return grants(41000, 'Robot Tutors');
    if (body.includes('little:*')) return grants(3, 'Little Lab');
    const ids = [...url.matchAll(/"((?:Robot Tutors|Little Lab)-\d+)"/g)].map((match) => match[1]);
    if (url.includes('/funders?')) return ids.map((id) => ({ id, name: id, type: 'foundation' }));
    return null;
  });
  assertEquals(results.filter((row: { id: string }) => row.id.startsWith('Little')).length, 3);
});

Deno.test('a name with local organizations stands for the national one that has most grants', async () => {
  const national = { ein: '110000002', name: 'Robot Tutors Inc', state: 'VA', grant_count: 60 };
  assertEquals(await grantSearches('Robot Tutors', sharing('Robot Tutors', [national])), { eins: [national.ein], names: ['VA'] });
  // "Inc" and "Incorporated" are the same.
  const spelledOut = { ...national, name: 'Robot Tutors Incorporated' };
  assertEquals((await grantSearches('Robot Tutors Inc', sharing('Robot Tutors Inc', [spelledOut]))).eins, [national.ein]);
});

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
    return null;
  });
  assertEquals(results.map((row: { id: string }) => row.id), ['f']);
});

Deno.test('of very many funders the best are returned, and only those are looked up', async () => {
  const search = async (count: number) => {
    // The last funders have the most grants; the others are found first.
    const grants = Array.from({ length: count }, (_, i) => ({ id: `${i}`, foundation_id: `f${i}`, grant_year: 2025, grant_amount: 100, grantee_name: 'Robot Tutors', grantee_ein: null }));
    const last = [1, 2, 2].flatMap((more, i) => Array.from({ length: more }, (_, j) => ({ ...grants[count - 1 - i], id: `more-${i}-${j}` })));
    const lookedUp = new Set<string>();
    const answer = await post({ peerNonprofits: ['Robot Tutors'] }, (url, body) => {
      if (body.includes('_words')) return [...grants, ...last];
      const ids = [...url.matchAll(/"(f\d+)"/g)].map((match) => match[1]);
      if (!url.includes('/funders?')) return null;
      for (const id of ids) lookedUp.add(id);
      return ids.map((id) => ({ id, name: id, type: 'foundation' }));
    });
    return { ids: answer.results.map((row: { id: string }) => row.id), more: answer.more, lookedUp: lookedUp.size };
  };
  const { ids, more, lookedUp } = await search(5003);
  assertEquals([ids.length, lookedUp, more], [5000, 5000, true]);
  assertEquals(ids.slice(0, 4), ['f5000', 'f5001', 'f5002', 'f0']);
  const all = await search(5000);
  assertEquals([all.ids.length, all.more], [5000, undefined]);
});
