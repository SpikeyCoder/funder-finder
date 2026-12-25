// Unit tests for src/lib/updateMatches.ts — searching for a project's funders and saving them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ts from 'typescript';

// The modules it imports, put in one file: a data: URL can't import a path
const read = (name) => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8').replace(/^import .*$/gm, '');
const { outputText } = ts.transpileModule(['supabaseProject', 'nteeCategories', 'projectMatches', 'updateMatches'].map(read).join('\n'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { updateMatches, lastUpdate, searchesOnOpening } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

const found = (...eins) => ({ body: { results: eins.map((foundation_ein) => ({ foundation_ein })) } });

/** Answers each search with the next of these; records the searches and the EINs saved. */
function site(t, ...answers) {
  const searches = [], saved = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
    searches.push({ url, headers, body: JSON.parse(body) });
    const { status = 200, body: reply } = await answers.shift();
    return new Response(typeof reply === 'string' ? reply : JSON.stringify(reply), { status });
  });
  const db = { saveStatus: 201 };
  const supabase = createClient('https://db.example', 'key', { global: { fetch: async (_url, { method, body }) => {
    if (method === 'POST') saved.push(JSON.parse(body).map((r) => `${r.project_id}:${r.funder_ein}`).join());
    return new Response(null, { status: method === 'POST' ? db.saveStatus : 204 });
  } } });
  return { searches, saved, db, update: (project, headers = {}) => updateMatches(supabase, project, headers) };
}

test('searches with what the project says, and saves what it finds', async (t) => {
  const { searches, saved, update } = site(t, found('1'), found('2'));
  assert.equal(lastUpdate('a'), undefined);
  assert.deepEqual(await update({
    id: 'a', name: 'Meals', description: 'Hot meals', fields_of_work: ['K'], keywords: ['seniors'],
    location_scope: [{ state: 'KY' }, { state: 'TN' }], budget_min: 100, budget_max: 200,
  }, { apikey: 'k' }), [{ foundation_ein: '1' }]);
  assert.match(searches[0].url, /\/functions\/v1\/match-funders$/);
  assert.equal(searches[0].headers.apikey, 'k');
  assert.deepEqual(searches[0].body, { mission: 'Hot meals', locationServed: 'KY, TN', budgetBand: '100-200' });
  assert.equal(lastUpdate('a'), 'saved');

  await update({ id: 'a', name: 'Meals', description: null, fields_of_work: ['B'], location_scope: null });
  assert.deepEqual(searches[1].body, { mission: 'Meals, Education' });
  assert.deepEqual(saved, ['a:1', 'a:2']);
});

test('asked again during an update, waits for it; asked later, searches again', async (t) => {
  const { searches, saved, update } = site(t, found('1'), found('1'));
  const project = { id: 'b', name: 'Meals' };
  await Promise.all([update(project), update(project)]);
  assert.equal(lastUpdate('b'), 'saved');
  assert.equal(searches.length, 1);
  assert.deepEqual(saved, ['b:1']);
  await update(project);
  assert.equal(searches.length, 2);
});

test('an older search finishing last does not replace a newer one, whatever became of it', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const [id, second, outcome] of [['c1', found('2'), 'saved'], ['c2', { status: 500, body: {} }, 'failed']]) {
    let finishFirst;
    const { saved, update } = site(t, new Promise((r) => { finishFirst = () => r(found('1')); }), second);
    const first = update({ id, name: 'Meals' });
    const newer = update({ id, name: 'Rides' });
    await newer.catch(() => {});
    finishFirst();
    if (outcome === 'saved') assert.deepEqual(await first, [{ foundation_ein: '2' }]);
    else await assert.rejects(first);
    assert.deepEqual(saved, outcome === 'saved' ? [`${id}:2`] : []);
    assert.equal(lastUpdate(id), outcome);
    t.mock.restoreAll();
  }
});

test('an older search finishing first waits for the newer one', async (t) => {
  let finishSecond;
  const { saved, update } = site(t, found('1'), new Promise((r) => { finishSecond = () => r(found('2')); }));
  const first = update({ id: 'c3', name: 'Meals' });
  const newer = update({ id: 'c3', name: 'Rides' });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(saved, []);
  assert.equal(lastUpdate('c3'), 'running');
  finishSecond();
  assert.equal(await first, await newer);
  assert.deepEqual(saved, ['c3:2']);
  assert.equal(lastUpdate('c3'), 'saved');
});

test('opening matches searches only for an owner with none, and not after a search in vain', async (t) => {
  const { update } = site(t, found(), found('1'), { status: 500, body: {} });
  const project = { id: 'f', name: 'Meals' };
  assert.equal(searchesOnOpening('f', true, true), true);
  assert.equal(searchesOnOpening('f', false, true), false);
  assert.equal(searchesOnOpening('f', true, false), false);
  const none = update(project);
  assert.equal(searchesOnOpening('f', true, true), true); // joins the one under way
  await none;
  assert.equal(searchesOnOpening('f', true, true), false);
  await update(project);
  assert.equal(searchesOnOpening('f', true, true), true);
  await assert.rejects(update(project));
  assert.equal(searchesOnOpening('f', true, true), false);
});

test('remembers finding none until an update finds some', async (t) => {
  const { saved, update } = site(t, found(), found('1'));
  await update({ id: 'd', name: 'Meals' });
  assert.equal(lastUpdate('d'), 'found none');
  assert.deepEqual(saved, []);
  await update({ id: 'd', name: 'Meals' });
  assert.equal(lastUpdate('d'), 'saved');
});

test('says why it failed, remembers that, and can be repeated', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { db, update } = site(t,
    { status: 429, body: { error: 'Too many searches.' } }, { status: 502, body: '<html>' },
    { body: '{"results":[{' }, { body: {} }, found('1'), found('1'));
  const project = { id: 'e', name: 'Meals' };
  for (const why of [/Too many searches/, /failed \(502\)/, /incomplete answer/, /incomplete answer/]) {
    await assert.rejects(update(project), why);
    assert.equal(lastUpdate('e'), 'failed');
  }
  db.saveStatus = 409;
  await assert.rejects(update(project), /could not be saved/);
  assert.equal(lastUpdate('e'), 'failed');
  db.saveStatus = 201;
  await update(project);
  assert.equal(lastUpdate('e'), 'saved');
});
