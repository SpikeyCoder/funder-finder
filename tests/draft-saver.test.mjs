import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/draftSaver.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { draftSaver } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);
const wait = ms => new Promise(r => setTimeout(r, ms));
const quiet = async fn => { const real = console.error; console.error = () => {}; try { await fn(); } finally { console.error = real; } };

test('typing saves once, when it pauses', async () => {
  const saved = [], states = [];
  const saver = draftSaver(async (id, text) => { saved.push([id, text]); }, (id, s) => states.push(s), 10);
  saver.edit('g', 'a'); saver.edit('g', 'ab');
  assert.equal(saver.hasUnsaved(), true);
  await wait(40);
  assert.deepEqual(saved, [['g', 'ab']]);
  assert.equal(states.at(-1), 'saved');
  assert.equal(saver.hasUnsaved(), false);
});

test('text typed during a save is saved after it, never before', async () => {
  const saved = [], states = [];
  const saver = draftSaver(async (id, text) => { await wait(text === 'old' ? 30 : 0); saved.push(text); }, (id, s) => states.push(s), 5);
  saver.edit('g', 'old');
  const first = saver.flush();
  await wait(5);
  saver.edit('g', 'new');
  await first;
  assert.equal(states.includes('saved'), false);
  await wait(40);
  assert.deepEqual(saved, ['old', 'new']);
  assert.equal(states.at(-1), 'saved');
});

test('a text that did not save is kept, and saves on the next try', () => quiet(async () => {
  let fail = true; const saved = [], states = [];
  const saver = draftSaver(async (id, text) => { if (fail) throw new Error('offline'); saved.push([id, text]); }, (id, s) => states.push([id, s]), 5000);
  saver.edit('g', 'a'); saver.edit('h', 'b');
  await saver.flush();
  assert.deepEqual(states.slice(-2), [['g', 'failed'], ['h', 'failed']]);
  assert.equal(saver.unsavedText('g'), 'a');
  fail = false;
  await saver.flush();
  assert.deepEqual(saved, [['g', 'a'], ['h', 'b']]);
  assert.equal(saver.hasUnsaved(), false);
}));

test('a new draft drops edits to the one before it', async () => {
  const saved = [];
  const saver = draftSaver(async (id, text) => { saved.push(text); }, () => {}, 5);
  saver.edit('g', 'old'); saver.discard('g');
  await wait(20);
  assert.deepEqual(saved, []);
});
