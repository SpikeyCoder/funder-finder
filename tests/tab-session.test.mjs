import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const src = readFileSync(new URL('../src/lib/tabSession.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(src, { compilerOptions: { module: 'ESNext', target: 'ES2020' } }).outputText;
const { holdsSessionFor } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('only the tab holding the user\'s own session counts as signed in', () => {
  const stored = JSON.stringify({ access_token: 't', user: { id: 'me' } });
  assert.equal(holdsSessionFor(stored, 'me'), true);
  assert.equal(holdsSessionFor(stored, 'someone-else'), false);
  assert.equal(holdsSessionFor(null, 'me'), false);
  assert.equal(holdsSessionFor('not json', 'me'), false);
  assert.equal(holdsSessionFor('null', 'me'), false);
});
