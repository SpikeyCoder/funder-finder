// Run: deno test supabase/functions/_shared/grantee_label_test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { isGranteeLabel } from './grantee_label.ts';

Deno.test('labels are not organizations', () => {
  for (const name of [
    'Individuals (aggregate)', 'Schedule I aggregate grants', 'SEE ATTACHED', 'See attached list', 'SCHEDULE ATTACHED',
    'Please see attached list', 'NAMES SEE ATTACHED SCHEDULE #1', '(SEE STATEMENT)', 'SEE STATEMENT A', 'REFER TO ATTACHED',
    'VARIOUS', 'Various local charities', 'VARIOUS CHURCHES', 'MISC DONATIONS 5000', 'OTHER', 'Other small grants',
    'INFORMATION ON FILE - AVAILABLE UPO', 'AVAILABLE UPON REQUEST', 'STUDENT 12', 'Scholarship recipients',
    'CONTRIBUTIONS PAID LESS THAN 5000', '501(c)(3) organizations', 'OTHER 501 (C) 3 CHARITIES', 'Not applicable', 'N/A', 'None', '---',
  ]) assertEquals(isGranteeLabel(name), true, name);
});

Deno.test('organizations with such words in their names are kept', () => {
  for (const name of [
    'NATIONAL MULTIPLE SCLEROSIS SOCIETY', 'Student Conservation Association', 'STUDENT ASSOCIATION', 'Scholarship America Inc',
    'SCHOLARSHIP FOUNDATION', 'CHARITY WATER', 'Charitable Union', 'THE OTHER ONES FOUNDATION', 'OTHER MINDS', 'FOR OTHERS',
    'FINS ATTACHED MARINE RESEARCH AND CONSERVATION', 'NO STRINGS ATTACHED GUITARS', 'SEE INTERNATIONAL', 'SEE', 'HELP ME SEE',
    'THE NEW YORK BAR FOUNDATION (SEE SCHEDULE R)', 'ALCOHOLICS ANONYMOUS', '501 COMMONS', 'BRAVE NEW FILMS 501(C)3', 'SEE KIDS DREAM', 'LISTENING HOUSE', 'SMALL STEPS',
    'FOUNDATION FOR INDIVIDUAL RIGHTS IN EDUCATION', 'AND THEN THERE WERE NONE', 'Niños', 'Treehouse',
  ]) assertEquals(isGranteeLabel(name), false, name);
});
