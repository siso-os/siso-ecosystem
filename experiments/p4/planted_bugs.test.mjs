import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { doOnce, IdempotencyLedger } from '../../packages/contract/reliability.api.ts';

// Three planted timing bugs: ALL THREE MUST FAIL under WarpClock (0 false greens).

test('PLANTED BUG 1: broken pause (5ms instead of 100ms) violates >=95ms contract', async () => {
  const store = new IdempotencyLedger({ maxKeys: 2 });
  const got = await store.take('k', 'b', 1_000);
  setTimeout(() => { if (got.kind === 'mine') void store.keep('k', got.claim, 7); }, 2);
  const t0 = performance.now();
  await doOnce({ store, key: 'k', fingerprint: 'b', holdMs: 1_000, pause: () => delay(5) }, () => assert.fail('ran'));
  assert.ok(performance.now() - t0 >= 95, 'must catch shortened backoff');
});

test('PLANTED BUG 2: wrong timer order (A at 500ms vs B at 200ms) violates A-before-B', async () => {
  const order = [];
  await Promise.all([
    delay(500).then(() => order.push('A')),
    delay(200).then(() => order.push('B')),
  ]);
  assert.deepEqual(order, ['A', 'B']);
});

test('PLANTED BUG 3: missing backoff delay (0ms) caught by elapsed budget check', async () => {
  const t0 = performance.now();
  await Promise.resolve();
  assert.ok(performance.now() - t0 >= 500, 'must catch missing sleep');
});
