import { researchContext, researchRules, sentencesOf, strings } from './research.ts';

function assertEquals(actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

const data = { findings: [], statistics: ['1 in 5'], localContext: '', recentTrends: [], fallbackUsed: false };

Deno.test('sentencesOf keeps decimals whole', () => {
  assertEquals(sentencesOf('In 2024, 12.5% of U.S. households struggled. Programs received $1.5 million.').map((s) => s.trim()).filter(Boolean),
    ['In 2024, 12.5% of U.S. households struggled', 'Programs received $1.5 million']);
});

Deno.test('strings keeps only text', () => {
  assertEquals(strings(['a', { stat: 'b' }, 1]), ['a']);
  assertEquals(strings('a'), []);
  assertEquals(strings(undefined), []);
});

Deno.test('researchRules says whether the figures have a source', () => {
  assertEquals(researchRules(data).includes('credited to the source'), true);
  assertEquals(researchRules({ ...data, fallbackUsed: true }).includes('never credit it to a source'), true);
  assertEquals(researchRules(null), '');
  assertEquals(researchContext({ ...data, statistics: [] }), '');
  assertEquals(researchContext(null), '');
});
