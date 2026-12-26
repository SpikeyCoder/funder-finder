import { assertEquals } from 'jsr:@std/assert@1';
import { mapAtMost, purposeQuery } from './purpose_search.ts';

Deno.test('a term without spaces finds those that begin with its stem', () => {
  for (const [term, query] of [['mentoring', 'mentor:*'], ['organic', 'organic:*'], ['arts', 'arts:*'], ['stem.', 'stem:*'], ['jóvenes', 'jóvene:*'], ['peer-mentoring', 'peer <-> mentor:*']]) {
    assertEquals(purposeQuery(term), query);
  }
});

Deno.test('a phrase keeps every word, and only words', () => {
  for (const [term, query] of [
    [' after-(school) ', 'after <-> school:*'],
    ['peer mentoring', 'peer <-> mentoring:*'],
    ["women's health", 'women <-> s <-> health:*'],
    ['k-12 school', 'k <-> 12 <-> school:*'],
    ['a & b:* | !c', 'a <-> b <-> c'],
  ]) assertEquals(purposeQuery(term), query);
  for (const term of ['&|!', '']) assertEquals(purposeQuery(term), null);
});

Deno.test('a very short last word is matched exactly', () => {
  for (const [term, query] of [["children's", 'children <-> s'], ['U.S.', 'U <-> S'], ['covid-19', 'covid <-> 19'], ['austin tx', 'austin <-> tx']]) {
    assertEquals(purposeQuery(term), query);
  }
});

Deno.test('mapAtMost keeps the order and never exceeds its limit', async () => {
  let running = 0;
  let most = 0;
  const waits = [30, 1, 20, 1, 1, 10, 1];
  const results = await mapAtMost(waits, 3, async (ms) => {
    most = Math.max(most, ++running);
    await new Promise((done) => setTimeout(done, ms));
    running--;
    return ms * 2;
  });
  assertEquals(results, waits.map((ms) => ms * 2));
  assertEquals(most, 3);
  assertEquals(await mapAtMost([], 3, () => Promise.resolve(1)), []);
});
