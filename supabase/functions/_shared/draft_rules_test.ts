import { FINISHED_DRAFT_RULES, isProfileOrg, profileFacts } from './draft_rules.ts';

function assertEquals(actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

Deno.test('profileFacts labels what is there and leaves out the rest', () => {
  assertEquals([...profileFacts({
    organization_name: ' Riverbend ', org_type: '501c3', budget_range: '250k_1m', fields_of_work: ['B', 'Education'],
    city: 'Charlotte ', state: 'NC', county: null, mission_statement: '',
  })], [
    ['Organization', 'Riverbend'], ['Organization type', '501(c)(3) nonprofit'], ['Fields of work', 'Education'],
    ['Annual budget', '$250,000 - $1,000,000'], ['Based in', 'Charlotte, NC'],
  ]);
  assertEquals([...profileFacts({ budget_range: 'prefer_not_to_say' })], []);
  assertEquals([...profileFacts(null)], []);
});

Deno.test('isProfileOrg is true only for the same name', () => {
  const profile = { organization_name: 'Riverbend' };
  assertEquals(isProfileOrg('riverbend ', profile), true);
  assertEquals(isProfileOrg('', profile), false);
  assertEquals(isProfileOrg('Riverbend', null), false);
  assertEquals(isProfileOrg('Hillside', profile), false);
});

Deno.test('the rules themselves show the model no bracketed blank', () => {
  assertEquals(/[[\]]/.test(FINISHED_DRAFT_RULES), false);
});
