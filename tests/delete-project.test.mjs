// Unit tests for src/lib/deleteProject.ts — deleting a project and saying what goes with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ts from 'typescript';

const { outputText } = ts.transpileModule(readFileSync(new URL('../src/lib/deleteProject.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { deleteProject, isProjectName, projectContents } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

function database(answer) {
  const calls = [];
  const supabase = createClient('https://db.example', 'key', { global: { fetch: async (input, { method }) => {
    const url = new URL(input);
    calls.push(`${method} ${url.pathname.split('/').pop()} ${url.searchParams}`);
    return answer(url);
  } } });
  return { supabase, calls };
}

test('deletes that project only', async () => {
  const { supabase, calls } = database(() => Response.json([{ id: 'p1' }]));
  await deleteProject(supabase, 'p1');
  assert.deepEqual(calls, ['DELETE projects id=eq.p1&select=id']);
});

test('deleting nothing, or an error, is a failure', async () => {
  await assert.rejects(deleteProject(database(() => Response.json([])).supabase, 'p1'), /No project/);
  await assert.rejects(deleteProject(database(() => Response.json({ message: 'timeout' }, { status: 500 })).supabase, 'p1'));
});

test('counts what the project holds, and says when it could not', async () => {
  const { supabase, calls } = database((url) => (url.pathname.endsWith('tasks')
    ? new Response(null, { status: 500 })
    : new Response(null, { status: 200, headers: { 'content-range': '*/1200' } })));
  assert.deepEqual(await projectContents(supabase, 'p1'), { grants: 1200, tasks: null });
  assert.ok(calls.every((call) => call.startsWith('HEAD ') && call.includes('project_id=eq.p1')), calls.join());
});

test('the name must be typed as it is shown', () => {
  assert.ok(isProjectName(' Hot Meals ', 'Hot  Meals'));
  assert.ok(isProjectName('Cafe\u0301', 'Caf\u00e9'));
  for (const typed of ['', 'hot meals', 'Hot Meal']) assert.equal(isProjectName(typed, 'Hot Meals'), false);
});
