// Unit tests for src/lib/nteeCategories.ts — one correct list of fields of work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/nteeCategories.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { NTEE_CATEGORIES, nteeLabel, fieldOfWorkLabel, projectMission } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

test('every letter once, under the label the matching uses', () => {
  assert.equal(NTEE_CATEGORIES.map((c) => c.code).join(''), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(new Set(NTEE_CATEGORIES.map((c) => c.label)).size, 26);
  for (const [code, word] of [['D', 'Animal'], ['E', 'Health'], ['L', 'Housing'], ['O', 'Youth'], ['P', 'Human Services'], ['X', 'Religion']]) {
    assert.match(nteeLabel(code), new RegExp(word));
  }
});

test('codes and typed words read as text', () => {
  assert.equal(nteeLabel('p20'), 'Human Services');
  assert.equal(nteeLabel('9'), '9');
  assert.equal(nteeLabel('—'), '—');
  assert.equal(fieldOfWorkLabel('P'), 'Human Services');
  assert.equal(fieldOfWorkLabel('mentoring'), 'mentoring');
});

test('fields and keywords stand in for a missing description, and are never sent as the terms to avoid', () => {
  const project = { name: 'Reading club', fields: ['B', 'mentoring'], keywords: ['mentoring', 'STEM'] };
  assert.equal(projectMission({ ...project, description: ' Tutoring for kids ' }), 'Tutoring for kids');
  assert.equal(projectMission({ ...project, description: ' ' }), 'Reading club, Education, mentoring, STEM');
  assert.equal(projectMission({ name: 'Reading club', description: null, fields: null, keywords: null }), 'Reading club');
  for (const page of ['NewProjectPage', 'ProjectWorkspace', 'ConversationalProjectSetup']) {
    const source = readFileSync(new URL(`../src/pages/${page}.tsx`, import.meta.url), 'utf8');
    const call = source.slice(source.indexOf('fetch(MATCH_FUNDERS_URL'));
    const body = call.slice(0, call.search(/^\s*\}\);$/m));
    assert.match(body, /mission: projectMission\(/, page);
    assert.doesNotMatch(body.replace(/projectMission\(\{.*?\}\)/s, ''), /keywords/, page);
  }
});

test('no page keeps a list of its own', () => {
  for (const folder of ['pages', 'components']) {
    const dir = new URL(`../src/${folder}/`, import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.tsx'))) {
      assert.doesNotMatch(readFileSync(new URL(file, dir), 'utf8'), /code: 'P', label:/, file);
    }
  }
});
