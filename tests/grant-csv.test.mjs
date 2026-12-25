import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const src = readFileSync(new URL('../src/lib/grantCsv.ts', import.meta.url), 'utf8').replace("'papaparse'", `'${import.meta.resolve('papaparse')}'`);
const js = ts.transpileModule(src, { compilerOptions: { module: 'ESNext', target: 'ES2020' } }).outputText;
const { guessColumns, NOTHING_SENT, readAmount, readCsv, readDay, readLink, sendGrants, toGrants } =
  await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const HEAD = 'Funder Name,Grant Title,Amount,Deadline,Notes\n';

test('a line break, comma or quote inside a cell stays in its cell', () => {
  const { rows } = readCsv('\uFEFF' + HEAD + '"Acme ""Best"" Fund",Youth,5000,2026-06-15,"How to apply:\r\nPhone: 1, 2\r\n\r\nRed Flags"\r\nBeta,Arts,1,2026-07-01,x\r\n');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { 'Funder Name': 'Acme "Best" Fund', 'Grant Title': 'Youth', Amount: '5000', Deadline: '2026-06-15', Notes: 'How to apply:\r\nPhone: 1, 2\r\n\r\nRed Flags' });
});

test('a blank cell leaves the cells after it where they are', () => {
  assert.deepEqual(readCsv(HEAD + 'Acme,,5000,2026-06-15,hello').rows, [{ 'Funder Name': 'Acme', 'Grant Title': '', Amount: '5000', Deadline: '2026-06-15', Notes: 'hello' }]);
  assert.equal(readCsv(HEAD + 'Acme\n,,,,\n\n').rows.length, 1);
});

test('files that would be misread are refused or pointed out', () => {
  assert.throws(() => readCsv(HEAD + 'Acme,"Youth,5000,2026-06-15,x\nBeta,Arts,1,2026-07-01,y'), /quotation mark/);
  assert.throws(() => readCsv(HEAD), /No rows/);
  assert.throws(() => readCsv(''), /No rows/);
  assert.equal(readCsv(HEAD + 'Acme,Youth,5,000,2026-06-15,x').shifted, 1);
  assert.equal(readCsv(HEAD + 'Acme,Youth,5,2026-06-15,x,,').shifted, 0);
});

test('a column without a name is offered only if something is in it', () => {
  assert.deepEqual(readCsv('Funder,,Amount,,\nAcme,,1,extra,').rows, [{ Funder: 'Acme', Amount: '1', 'Column 4': 'extra' }]);
});

test('columns are guessed, each used once', () => {
  assert.deepEqual(guessColumns(['Funder Name', 'Grant Title', 'Status', 'Amount', 'Deadline', 'Notes', 'URL', 'Source', 'Added', 'Updated']),
    { funder_name: 'Funder Name', grant_title: 'Grant Title', amount: 'Amount', deadline: 'Deadline', status: 'Status', notes: 'Notes', url: 'URL' });
  assert.deepEqual(guessColumns(['Grant Amount', 'Updated', 'Organization']), { funder_name: 'Organization', amount: 'Grant Amount' });
});

test('amounts, dates and links are read, and never guessed at', () => {
  for (const [text, value] of [['$1,234.50', 1234.5], ['50000', 50000], ['€ 500', 500], ['500 USD', 500], ['1,000 - 5,000', null], ['up to 5k', null], ['50.000', null], ['5,00', null]]) assert.equal(readAmount(text), value, text);
  for (const [text, value] of [['2026-06-15', '2026-06-15'], ['2026-06-15T00:00:00Z', '2026-06-15'], ['6/15/2026', '2026-06-15'], ['15/6/2026', '2026-06-15'], ['3/4/2026', '2026-03-04'], ['15.06.2026', '2026-06-15'], ['15 March 2027', '2027-03-15'], ['Mar 15, 2027', '2027-03-15'], ['6/15/26', '2026-06-15'], ['15-Jun-26', '2026-06-15'], ['15-Jun-2026', '2026-06-15'], ['2026/06/15', '2026-06-15'], ['Jun 15, 26', '2026-06-15'], ['1 Sept. 2026', '2026-09-01'], ['6/15/2026 0:00', '2026-06-15'], ['6/15/26 12:00 AM', '2026-06-15'], ['2026-06-15 00:00:00+00', '2026-06-15'], ['2026-06-15T09:30:00.000-07:00', '2026-06-15'], ['2026-02-30', null], ['31 Feb 2026', null], ['Rolling', null], ['Spring 2026', null], ['15 Foo 2026', null], ['2026', null]]) assert.equal(readDay(text), value, text);
  for (const [text, value] of [['https://a.org/x?y=1', 'https://a.org/x?y=1'], ['www.a.org', 'https://www.a.org'], ['marginalized communities', null], ['statutes', null], ['mailto:a@b.org', null], ['ftp://a.org', null]]) assert.equal(readLink(text), value, text);
});

test('rows become grants; what is left out or left blank is counted', () => {
  const { rows, headers } = readCsv('Funder,Title,Amount,Deadline,Link\nAcme,Youth,"$5,000",6/15/2026,a.org\n,No funder,1,2026-01-01,\nBeta,,lots,Rolling,somewhere nice');
  const { grants, noFunder, unread } = toGrants(rows, guessColumns(headers));
  assert.deepEqual(grants, [
    { funder_name: 'Acme', grant_title: 'Youth', amount: 5000, deadline: '2026-06-15', status: null, notes: null, url: 'https://a.org' },
    { funder_name: 'Beta', grant_title: null, amount: null, deadline: null, status: null, notes: null, url: null },
  ]);
  assert.equal(noFunder, 1);
  assert.deepEqual(unread, { amount: 1, deadline: 1, url: 1 });
  assert.equal(toGrants(rows, {}).grants.length, 0);
});

test('an import that stops goes on from the last batch saved', async () => {
  const grants = Array.from({ length: 450 }, (_, i) => ({ funder_name: 'F' + i }));
  const sent = [];
  let down = true, last = NOTHING_SENT;
  const send = async rows => {
    if (sent.length === 1 && down) { down = false; throw new Error('down'); }
    sent.push(rows.length);
    return { imported: rows.length - 1, skipped: 1, errors: [] };
  };
  await assert.rejects(sendGrants(grants, last, send, p => { last = p; }));
  assert.equal(last.sent, 200);
  assert.deepEqual(await sendGrants(grants, last, send, p => { last = p; }), { sent: 450, imported: 447, skipped: 3, failed: 0 });
  assert.deepEqual(sent, [200, 200, 50]);
});
