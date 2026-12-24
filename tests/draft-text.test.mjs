import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/draftText.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { draftBlocks, draftSpans, plainDraft } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

const DRAFT = `# Garden Proposal

## Need
We serve **120 students** in *two* schools.
- **Outcome:** more fresh food
  - second level
1. First step
---
### Budget
Cost is 5 * 3 * 2 and a footnote* here.`;

test('a draft becomes blocks, with its marks taken as layout', () => {
  assert.deepEqual(draftBlocks(DRAFT), [
    { kind: 'heading', level: 1, text: 'Garden Proposal' },
    { kind: 'heading', level: 2, text: 'Need' },
    { kind: 'paragraph', text: 'We serve **120 students** in *two* schools.' },
    { kind: 'item', marker: '•', depth: 0, text: '**Outcome:** more fresh food' },
    { kind: 'item', marker: '•', depth: 1, text: 'second level' },
    { kind: 'item', marker: '1.', depth: 0, text: 'First step' },
    { kind: 'rule' },
    { kind: 'heading', level: 3, text: 'Budget' },
    { kind: 'paragraph', text: 'Cost is 5 * 3 * 2 and a footnote* here.' },
  ]);
});

test('bold and italic are read, and asterisks that are neither are kept', () => {
  assert.deepEqual(draftSpans('We serve **120 students** in *two* schools.'), [
    { text: 'We serve ' }, { text: '120 students', bold: true }, { text: ' in ' }, { text: 'two', italic: true }, { text: ' schools.' },
  ]);
  for (const kept of ['5 * 3 * 2', 'a footnote* here', '** not bold **', '#1 priority', 'snake_case_name', '****', 'Costs (*) and fees (*) apply', 'cost* and fee*']) {
    assert.deepEqual(draftSpans(kept), [{ text: kept }]);
  }
  assert.deepEqual(draftSpans('**5** and **2**'), [{ text: '5', bold: true }, { text: ' and ' }, { text: '2', bold: true }]);
  assert.deepEqual(draftSpans('*5* and *2*'), [{ text: '5', italic: true }, { text: ' and ' }, { text: '2', italic: true }]);
  assert.deepEqual(draftSpans('***Both***'), [{ text: 'Both', bold: true, italic: true }]);
  assert.deepEqual(draftSpans('**a *b* c**'), [{ text: 'a ', bold: true }, { text: 'b', bold: true, italic: true }, { text: ' c', bold: true }]);
  assert.deepEqual(draftSpans('*a **b** c*'), [{ text: 'a ', italic: true }, { text: 'b', italic: true, bold: true }, { text: ' c', italic: true }]);
});

test('a copied draft carries no marks', () => {
  assert.equal(plainDraft(DRAFT), `Garden Proposal

Need
We serve 120 students in two schools.
• Outcome: more fresh food
  • second level
1. First step

Budget
Cost is 5 * 3 * 2 and a footnote* here.`);
  assert.equal(plainDraft(''), '');
  for (const kept of ['Sincerely,\nJane\nDirector', '| A | B |\n|---|---|\n| 1 | 2 |']) {
    assert.equal(plainDraft(kept), kept);
    assert.deepEqual(draftBlocks(kept), [{ kind: 'paragraph', text: kept }]);
  }
  assert.equal(plainDraft('## Experience with C#\n## Closed ##'), 'Experience with C#\nClosed');
});
