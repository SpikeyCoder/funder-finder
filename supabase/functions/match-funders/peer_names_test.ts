// Run: deno test --allow-env supabase/functions/match-funders
import { assertEquals } from 'jsr:@std/assert@1';
import { granteeNameQuery, hasWordsInOrder } from './peer_names.ts';

Deno.test('a name is looked up as separate words and as joined ones', () => {
  assertEquals(granteeNameQuery(['parkinson']), '(parkinson:*)');
  assertEquals(granteeNameQuery(['food', 'bank']), '(food:* & bank:*) | (foodbank:*)');
  assertEquals(
    granteeNameQuery(['sit', 'stay', 'read']),
    '(sit:* & stay:* & read:*) | (sitstay:* & read:*) | (sit:* & stayread:*) | (sitstayread:*)',
  );
});

Deno.test('a very short word is looked up only as it is', () => {
  assertEquals(granteeNameQuery(['st', 'jude']), '(st & jude:*) | (stjude:*)');
});

Deno.test('a name without words is not looked up', () => {
  assertEquals(granteeNameQuery([]), null);
});

Deno.test('the words must be in order', () => {
  assertEquals(hasWordsInOrder('AMERICAN HEART ASSOCIATION', ['american', 'heart']), true);
  assertEquals(hasWordsInOrder('SitStayRead', ['sit', 'stay', 'read']), true);
  assertEquals(hasWordsInOrder('Heart of American Kids', ['american', 'heart']), false);
  assertEquals(hasWordsInOrder('BIG BROTHERS', ['big', 'brothers', 'big', 'sisters']), false);
});
