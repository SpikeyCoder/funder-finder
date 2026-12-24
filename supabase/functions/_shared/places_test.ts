import { namesPlace, placesInWords } from './places.ts';

function assertEquals(actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

Deno.test('placesInWords spells out states and counties', () => {
  assertEquals(placesInWords([{ state: 'WA', county: 'King' }, { state: 'or' }, { state: 'National' }]), 'King County, Washington; Oregon; National');
  assertEquals(placesInWords(null), '');
});

Deno.test('namesPlace finds a place by name, never inside another word', () => {
  assertEquals(namesPlace('Schools in Oregon are growing', 'King County, Washington; Oregon'), true);
  assertEquals(namesPlace('Education because of care', 'CA'), false);
  assertEquals(namesPlace('One or the other', 'OR'), false);
  assertEquals(namesPlace('Hunger in Oregon', 'OR'), true);
  assertEquals(namesPlace('Anything', ''), false);
});
