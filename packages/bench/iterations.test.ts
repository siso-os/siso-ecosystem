import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { TOMBSTONE_SCHEMA } from '../miner/index.ts';
import { fileValue, iterations, logValue, Missing } from './iterations.ts';

const timestamp = '2026-12-01T00:00:00Z';
const experiment = { goalId: 'errors', metric: 'errors', unit: 'count', timestamp, hypothesisId: 'last-error' };
const kept = { ...experiment, schema: 'siso.improvement/1', status: 'verified', netDeltaPct: 100, after: 0, multiplier: null };
const stone = {
  ...experiment, schema: TOMBSTONE_SCHEMA, hypothesisId: 'worse', median: 1, currentBest: 0,
  signature: 'worse', summary: 'more errors', reason: 'regression',
};
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-logs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, ...rows: unknown[]) => writeFileSync(join(root, path), rows.map(r => JSON.stringify(r)).join('\n'));
  return { root, write };
}

test('the shared parser preserves a held zero and counts only measured improvements toward gain', t => {
  const { root, write } = setup(t);
  const paths = ['log', 'EVOLVE-TOMBSTONES.jsonl'];
  write('log', kept, { ...kept, hypothesisId: 'partial', netDeltaPct: 50 }, kept);
  write('EVOLVE-TOMBSTONES.jsonl', stone);
  const rows = iterations(root, paths);
  assert.equal(logValue(rows, 'iterations', paths).value, 3);
  assert.equal(logValue(rows, 'verified', paths).value, 2);
  assert.deepEqual(logValue(rows, 'reverted', paths), { value: 1, samples: [], detail: 'log + EVOLVE-TOMBSTONES.jsonl' });
  const scope = '{"goal":"errors","metric":"errors","unit":"count"}';
  assert.deepEqual(logValue(rows, 'net-delta', paths), { value: 75, samples: [], scope, detail: scope + ' 75%' });
  write('EVOLVE-TOMBSTONES.jsonl', { ...stone, hypothesisId: kept.hypothesisId });
  assert.throws(() => iterations(root, paths), /conflicting/);
  write('EVOLVE-TOMBSTONES.jsonl', { ...stone, median: null });
  assert.throws(() => iterations(root, paths), /median/);
});

test('only one completed result supersedes pending evidence and unrelated scopes cannot be averaged', t => {
  const { root, write } = setup(t);
  const entrySha256 = 'a'.repeat(64);
  const pending = { entrySha256, tsUtc: timestamp, status: 'PENDING_BENCH' };
  const finished = { entrySha256, at: timestamp, status: 'verified', netDeltaPct: 5 };
  write('log', pending, finished, pending, { ...pending, entrySha256: 'b'.repeat(64) });
  const rows = iterations(root, ['log']);
  assert.deepEqual(rows, [finished, { ...pending, entrySha256: 'b'.repeat(64), status: 'pending' }]);
  assert.equal(logValue(rows, 'net-delta', []).detail, 'legacy 5%');
  assert.throws(() => logValue([...rows, kept], 'net-delta', []), /legacy 5%, .* 100%/);
  assert.throws(() => logValue([], 'net-delta', []), /no measured deltas/);
  assert.throws(() => logValue([{}], 'net-delta', []), /need netDeltaPct/);
  for (const bad of [null, { ...pending, entrySha256: 'a' }, { ...kept, goalId: '' }, { ...kept, status: 'unknown' },
    { ...kept, timestamp: '2026-14-01T00:00:00Z' }, { ...kept, timestamp: '2026-10-01' }]) {
    write('log', bad);
    assert.throws(() => iterations(root, ['log']));
  }
});

test('file probes read counts, UTF-8 byte estimates and fail on missing evidence', t => {
  const { root, write } = setup(t);
  write('report', { bugs: [1, 2], strikes: [], sourceLines: 200 });
  const read = (metric: string, ...paths: string[]) => fileValue(root, { kind: 'file', metric, paths });
  assert.equal(read('bugs', 'report'), 2);
  assert.equal(read('strikes', 'report'), 0);
  assert.equal(read('shape', 'report'), 200);
  write('title', 'ππ');
  assert.equal(read('tokens', 'title', 'title'), 4);
  assert.throws(() => read('other', 'report'), /unsupported file metric/);
  assert.throws(() => read('bugs', 'absent'), e => e instanceof Missing && e.message === 'missing absent');
});
