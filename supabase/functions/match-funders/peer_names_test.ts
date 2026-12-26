// Run: deno test --allow-env supabase/functions/match-funders
import { assertEquals } from 'jsr:@std/assert@1';
import { granteeNameQuery, hasWordsInOrder, joinPossessives } from './peer_names.ts';

Deno.test('a name is looked up as separate words and as joined ones', () => {
  assertEquals(granteeNameQuery(['parkinson']), '(parkinson:*)');
  assertEquals(granteeNameQuery(['food', 'bank']), '(food:* & bank:*) | (foodbank:*)');
  assertEquals(
    granteeNameQuery(['sit', 'stay', 'read']),
    '(sit:* & stay:* & read:*) | (sitstay:* & read:*) | (sit:* & stayread:*) | (sitstayread:*)',
  );
});

Deno.test('a word that ends in s is also looked up with an apostrophe before it', () => {
  assertEquals(granteeNameQuery(['childrens', 'fund']), '((childrens:* | children & s) & fund:*) | (childrensfund:*)');
  assertEquals(granteeNameQuery(['business']), '(business:*)');
  assertEquals(granteeNameQuery(['als']), '((als:* | al & s))');
});

Deno.test('an s after an apostrophe or a space belongs to the word before it', () => {
  for (const name of ["Children's Fund", 'Children’s Fund', 'Children S Fund', "Children 's Fund", 'Childrens Fund']) {
    assertEquals(joinPossessives(name).toLowerCase(), 'childrens fund');
    assertEquals(hasWordsInOrder(name, ['childrens', 'fund']), true);
    assertEquals(hasWordsInOrder(name, ['children', 'fund']), true);
  }
  assertEquals(joinPossessives('U S Soccer'), 'U S Soccer');
  assertEquals(joinPossessives('Children Sing'), 'Children Sing');
  assertEquals(hasWordsInOrder('JAMES S MCDONNELL FOUNDATION', ['james', 'mcdonnell']), true);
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
