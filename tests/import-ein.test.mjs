import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Nothing here reads a spreadsheet, so its imports are left out.
const src = readFileSync(new URL('../src/utils/migrationParsers.ts', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
const js = ts.transpileModule(src, { compilerOptions: { module: 'ESNext', target: 'ES2020' } }).outputText;
const { cleanEin, matchFundersByEin } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('an EIN is read as the funders table stores it: nine digits, no dash', () => {
  assert.equal(cleanEin('06-1532898'), '061532898');
  assert.equal(cleanEin(' 061532898 '), '061532898');
  assert.equal(cleanEin('61532898'), '061532898'); // the spreadsheet dropped the zero
  assert.equal(cleanEin('6-1532898'), '061532898');
  assert.equal(cleanEin('12345'), null);
  assert.equal(cleanEin('0615328981'), null);
  assert.equal(cleanEin(''), null);
  assert.equal(cleanEin(null), null);
});

test('imported EINs find their funder, under the EIN the import looks it up by', async () => {
  const row = { id: '061532898', name: 'Silver', foundation_ein: '061532898' };
  const db = { from: () => ({ select: () => ({ in: async (_col, eins) => ({ data: eins.includes(row.foundation_ein) ? [row] : [] }) }) }) };
  for (const written of ['06-1532898', '61532898']) {
    const found = await matchFundersByEin([cleanEin(written)], db);
    assert.deepEqual(found.get(cleanEin(written)), { id: '061532898', name: 'Silver' });
  }
});
