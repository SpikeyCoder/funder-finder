// Unit tests for src/lib/projectMatches.ts — saving a project's matched funders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/projectMatches.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { matchRows, saveMatches } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
);

const funder = (n) => ({ foundation_ein: String(100000000 + n), name: `Funder ${n}`, fit_score: 0.5 });

/** A real client whose requests are recorded and answered here. */
function client(statusFor = () => 204) {
  const sent = [];
  const fetch = async (url, { method, headers, body }) => {
    const status = statusFor(method);
    sent.push({ method, url: new URL(url), prefer: new Headers(headers).get('prefer'), body: body && JSON.parse(body) });
    return new Response(status === 204 ? null : JSON.stringify({ message: 'no' }), { status });
  };
  return { sent, supabase: createClient('https://db.example', 'key', { global: { fetch } }) };
}

test('a funder listed twice is saved once, first place kept', () => {
  const rows = matchRows('p', [
    { id: '61532898', foundation_ein: '061532898', name: 'Silver', fit_score: 0.4 },
    { id: '061532898', foundation_ein: '061532898', name: 'SILVER', fit_score: 0.3 },
    { id: '61532898', foundation_ein: null, name: 'Silver again' },
    { id: null, foundation_ein: null, name: 'No EIN' },
    { id: 'abc', name: null },
  ], 'now');
  assert.deepEqual(rows.map((r) => [r.funder_ein, r.funder_name, r.match_score]), [['061532898', 'Silver', 40], ['abc', 'abc', 0]]);
});

test('duplicates do not use up the 50 places', () => {
  const rows = matchRows('p', [funder(0), funder(0), ...Array.from({ length: 60 }, (_, i) => funder(i))], 'now');
  assert.equal(rows.length, 50);
  assert.equal(new Set(rows.map((r) => r.funder_ein)).size, 50);
});

test('a funder that gave to peers is marked', () => {
  const rows = matchRows('p', [{ ...funder(1), peer_match_count: 3 }, { ...funder(2), peer_match_count: 0 }, funder(3)], 'now');
  assert.deepEqual(rows.map((r) => r.gives_to_peers), [true, false, false]);
});

test('saves the new matches, then removes only the old ones', async () => {
  const { sent, supabase } = client();
  await saveMatches(supabase, 'p1', [funder(1), funder(2)]);
  assert.deepEqual(sent.map((s) => s.method), ['POST', 'DELETE']);
  assert.equal(sent[0].url.searchParams.get('on_conflict'), 'project_id,funder_ein');
  assert.match(sent[0].prefer, /resolution=merge-duplicates/);
  assert.equal(sent[0].body.length, 2);
  assert.equal(sent[1].url.searchParams.get('project_id'), 'eq.p1');
  assert.equal(sent[1].url.searchParams.get('funder_ein'), 'not.in.("100000001","100000002")');
});

test('a failed save removes nothing and says so', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { sent, supabase } = client((method) => (method === 'POST' ? 409 : 204));
  await assert.rejects(saveMatches(supabase, 'p1', [funder(1)]), /could not be saved/);
  assert.deepEqual(sent.map((s) => s.method), ['POST']);
});

test('says so when only the old matches could not be removed', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { sent, supabase } = client((method) => (method === 'DELETE' ? 409 : 204));
  await assert.rejects(saveMatches(supabase, 'p1', [funder(1)]), /are saved, but some old ones/);
  assert.deepEqual(sent.map((s) => s.method), ['POST', 'DELETE']);
});

test('no results leave the old matches alone', async () => {
  const { sent, supabase } = client();
  await saveMatches(supabase, 'p1', []);
  assert.equal(sent.length, 0);
});
