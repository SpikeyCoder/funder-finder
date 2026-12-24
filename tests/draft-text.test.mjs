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
  for (const kept of ['Sincerely,\nJane\nDirector', 'Yes | No\nMaybe']) {
    assert.equal(plainDraft(kept), kept);
    assert.deepEqual(draftBlocks(kept), [{ kind: 'paragraph', text: kept }]);
  }
  assert.equal(plainDraft('## Experience with C#\n## Closed ##'), 'Experience with C#\nClosed');
});

test('a table is laid out as one, and copied as columns', () => {
  const table = 'Budget:\n| Item | Amount |\n|:---|---:|\n| **Staff** | $31,000 |\n| Rent \\| power |\n| Total | $1 | extra |\nThat is all.';
  assert.deepEqual(draftBlocks(table), [
    { kind: 'paragraph', text: 'Budget:' },
    { kind: 'table', header: ['Item', 'Amount'], rows: [['**Staff**', '$31,000'], ['Rent | power', ''], ['Total', '$1 | extra']] },
    { kind: 'paragraph', text: 'That is all.' },
  ]);
  assert.equal(plainDraft(table), 'Budget:\nItem\tAmount\nStaff\t$31,000\nRent | power\t\nTotal\t$1 | extra\nThat is all.');
  // An empty cell keeps its column, at the end too
  assert.deepEqual(draftBlocks('| A | B |\n|---|---|\n| | |')[0].rows, [['', '']]);
  assert.deepEqual(draftBlocks('A | B\n--|--\n1 | 2')[0], { kind: 'table', header: ['A', 'B'], rows: [['1', '2']] });
  // Nor does it move the header along when the draft is copied
  assert.equal(plainDraft('|  | Year 1 |\n|---|---|\n| Staff | 5 | |'), '\tYear 1\nStaff\t5');
  // A heading or a list right under it is not a row
  assert.deepEqual(draftBlocks('| A | B |\n|---|---|\n| 1 | 2 |\n## Goals | Outcomes\n- pick A | B').map(b => b.kind), ['table', 'heading', 'item']);
  // A rule under other text, or with other columns, makes no table
  assert.equal(draftBlocks('| A | B |\n|---|\n| 1 | 2 |')[0].kind, 'paragraph');
});
