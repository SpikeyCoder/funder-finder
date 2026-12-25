// Unit tests for src/lib/firstProject.ts — onboarding creates one project, however often its step is saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ts from 'typescript';

const { outputText } = ts.transpileModule(readFileSync(new URL('../src/lib/firstProject.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { findFirstProject, formFor, saveFirstProject } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

/** A database that gives this answer and records what it was asked. */
function database(answer, status = 200) {
  const calls = [];
  const supabase = createClient('https://db.example', 'key', { global: { fetch: async (url, { method, body }) => {
    const sent = body && JSON.parse(body);
    calls.push({ method, query: decodeURIComponent(new URL(url).search), sent });
    return new Response(JSON.stringify(answer ?? { id: 'p1', ...sent }), { status });
  } } });
  return { supabase, calls };
}

const form = { name: ' Meals ', description: '', funding: '$50,000', focusArea: 'Health' };
const saved = { id: 'p1', name: 'Meals', description: null, fields_of_work: ['Health'], budget_min: 50000, budget_max: 50000 };

test('creates the project the first time', async () => {
  const { supabase, calls } = database();
  const project = await saveFirstProject(supabase, 'u1', form, null);
  assert.equal(project.id, 'p1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].sent, {
    user_id: 'u1', name: 'Meals', description: null, fields_of_work: ['Health'],
    budget_min: 50000, budget_max: 50000, is_default: true,
  });
});

test('saved again unchanged, asks the database for nothing', async () => {
  const { supabase, calls } = database();
  assert.equal(await saveFirstProject(supabase, 'u1', form, saved), saved);
  assert.deepEqual(calls, []);
});

test('saved again with a change, updates only what changed in that project', async () => {
  const { supabase, calls } = database();
  await saveFirstProject(supabase, 'u1', { ...form, description: 'Hot meals', funding: '' }, saved);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.match(calls[0].query, /id=eq\.p1/);
  assert.deepEqual(calls[0].sent, { description: 'Hot meals', budget_min: null, budget_max: null });
});

test('a project deleted since is created again', async () => {
  const sent = [];
  const supabase = createClient('https://db.example', 'key', { global: { fetch: async (_url, { method, body }) => {
    sent.push(method);
    return method === 'PATCH' ? Response.json([]) : Response.json({ id: 'p2', ...JSON.parse(body) });
  } } });
  assert.equal((await saveFirstProject(supabase, 'u1', { ...form, name: 'Rides' }, saved)).id, 'p2');
  assert.deepEqual(sent, ['PATCH', 'POST']);
});

test('the form for a saved project saves nothing back, even when the project holds more than it shows', async () => {
  const { supabase, calls } = database();
  const fuller = { ...saved, fields_of_work: ['K', 'P'], budget_min: 1000, budget_max: 90000 };
  assert.deepEqual(formFor(fuller), { name: 'Meals', description: '', funding: '$1,000', focusArea: 'K' });
  for (const project of [saved, fuller, { id: 'p2', name: 'Bare' }]) {
    assert.equal(await saveFirstProject(supabase, 'u1', formFor(project), project), project);
  }
  assert.deepEqual(calls, []);
});

test('finds the project onboarding recorded, and reports a failed lookup', async () => {
  const found = database([{ projects: saved }]);
  assert.deepEqual(await findFirstProject(found.supabase, 'u1'), saved);
  assert.match(found.calls[0].query, /user_id=eq\.u1/);
  assert.equal(await findFirstProject(database([{ projects: null }]).supabase, 'u1'), null);
  assert.equal(await findFirstProject(database([]).supabase, 'u1'), null);
  await assert.rejects(findFirstProject(database({ message: 'down' }, 500).supabase, 'u1'));
  await assert.rejects(saveFirstProject(database({ message: 'down' }, 500).supabase, 'u1', form, null));
});
