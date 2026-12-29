import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, runTs, put } from '../test-support/support.ts';
import { audit } from '../test-support/audit.ts';

test('a simulated handoff needs a drain by the current owner at the expected epoch', t => {
  const dir = makeTmp(t), resourceId = 'stream';
  const start = { epoch: 1, to: 'draining-legacy' }, stop = { epoch: 2, to: 'both-disabled', drained: 'legacy' };
  const finish = { epoch: 3, to: 'target-owned' };
  const check = (steps: readonly unknown[], status: 0 | 1) => audit(dir, 'ownership', { resourceId, steps }, status);
  assert.deepEqual(check([start, stop, finish], 0), { ok: true, epoch: 4, state: 'target-owned' });
  assert.match(String(check([start, { ...stop, drained: 'target' }, finish], 1)['reason']), /invalid drain receipt/);
  assert.match(String(check([start, finish], 1)['reason']), /stale epoch/);
  assert.deepEqual(check([start], 1), { ok: false, epoch: 2, state: 'draining-legacy' });
});

test('insufficient FIFO capacity duplicates effects across restarts and seeded redelivery', t => {
  const dir = makeTmp(t), a = { id: 'A', key: 'a' }, b = { id: 'B', key: 'b' };
  const plan = { deliveries: [a, b], seed: 7, runs: 30, capacity: 2 };
  assert.deepEqual(audit(dir, 'redelivery', plan, 0), { ok: true, restart: { runs: 7, acts: ['ledger.apply', 'ledger.apply'] },
    propertyFailure: null, search: { found: null, inputs: 30, corpus: 2, signatures: 2 }, minimal: null });
  const fault = audit(dir, 'redelivery', { ...plan, capacity: 1 }, 1);
  assert.match(JSON.stringify(fault['restart']), /answer lost of act 2.*duplicate effect/);
  assert.match(String(fault['propertyFailure']), /property failed on seed 16/);
  assert.deepEqual(fault['search'], { found: [a, b, a], inputs: 3, corpus: 2, signatures: 2 });
  assert.deepEqual(fault['minimal'], [a, b, a]);
});

test('shrinking discards unrelated deliveries around a key collision, and zero runs are invalid', t => {
  const cwd = makeTmp(t), a = { id: 'first', key: 'same' }, b = { id: 'second', key: 'same' };
  const plan = { deliveries: [{ id: 'other', key: 'other' }, a, b], seed: 1, runs: 1, capacity: 3 };
  assert.deepEqual(audit(cwd, 'redelivery', plan, 1)['minimal'], [a, b]);
  put(cwd, { 'bad.json': { ...plan, runs: 0 } });
  const result = runTs('bin/siso.ts', ['audit', 'redelivery', 'bad.json'], { cwd });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /integer/);
});
