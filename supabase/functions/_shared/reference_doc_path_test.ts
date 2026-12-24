import { isReferenceDocPath } from './reference_doc_path.ts';

function assertEquals(actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

const user = 'd46d11e4-7e24-4a89-82e4-ce54e445fa83';
const grant = '0378a60b-0f37-4915-837b-04f40f39b9ef';

Deno.test("isReferenceDocPath takes only the user's own upload paths", () => {
  assertEquals(isReferenceDocPath(`reference-docs/${user}/${grant}/1798069537920.pdf`, user), true);
  for (const path of [
    `reference-docs/${grant}/${grant}/1.pdf`, `reference-docs/${user}/${grant}/../1.pdf`,
    `reference-docs/${user}/%2e%2e/1.pdf`, `reference-docs/${user}/${grant}/1.p?f`, null,
  ]) assertEquals(isReferenceDocPath(path, user), false);
});
