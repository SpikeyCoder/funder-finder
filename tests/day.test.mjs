import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/day.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { showDay, localDay, isPast } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

for (const zone of ['America/Los_Angeles', 'UTC', 'Pacific/Auckland']) {
  test(`a day is shown and compared as written in ${zone}`, () => {
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      assert.equal(showDay('2026-12-31', {}, 'en-US'), '12/31/2026');
      assert.equal(showDay('2027-01-01', { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US'), 'January 1, 2027');
      assert.equal(localDay(new Date(2027, 0, 5)), '2027-01-05');
      const today = new Date();
      assert.equal(isPast(localDay(today)), false);
      assert.equal(isPast(localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))), true);
      assert.equal(isPast(localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1))), false);
    } finally {
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
    }
  });
}
