import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { doOnce, IdempotencyLedger, retry, RetryBudget } from '../../packages/contract/reliability.api.ts';

// Realistic timer/timeout/backoff/sleep integration suite built directly on
// Bedrock's real `doOnce` + `retry` modules plus real child processes and sockets.

test('1. Bedrock retry() full-jitter exponential backoff over 5 real attempts (~1.5s-3s)', async () => {
  let attempts = 0;
  const t0 = performance.now();
  const res = await retry(
    async () => {
      attempts++;
      if (attempts < 5) throw new Error('503 transient');
      return 'ok';
    },
    {
      budget: new RetryBudget(),
      maxAttempts: 5,
      baseMs: 250,
      capMs: 2000,
      rng: () => 0.99, // deterministic near-cap jitter: ~250 + 500 + 1000 + 2000 = 3750ms
      sleep: (ms) => delay(ms),
    },
  );
  const dt = performance.now() - t0;
  assert.equal(res, 'ok');
  assert.equal(attempts, 5);
  assert.ok(dt >= 3500, `expected virtual backoff >= 3500 ms, got ${dt.toFixed(1)} ms`);
});

test('2. Bedrock doOnce() default 100ms polling wait x 3 conflicts (~300ms)', async () => {
  const store = new IdempotencyLedger({ maxKeys: 4 });
  await store.take('k-slow', 'fp', 5_000);
  const t0 = performance.now();
  const out = await doOnce({ store, key: 'k-slow', fingerprint: 'fp', holdMs: 5_000, waits: 3 }, () => {
    throw new Error('must not run');
  });
  const dt = performance.now() - t0;
  assert.equal(out.kind, 'conflict');
  assert.ok(dt >= 280, `expected virtual wait >= 280 ms, got ${dt.toFixed(1)} ms`);
});

test('3. Multi-process child /bin/sleep 3 killed by 1500ms parent timeout', async () => {
  const t0 = performance.now();
  const child = spawn('/bin/sleep', ['3']);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 1500);
  await new Promise((resolve) => child.once('exit', resolve));
  clearTimeout(timer);
  const dt = performance.now() - t0;
  assert.equal(timedOut, true);
  assert.ok(dt >= 1450 && dt < 2800, `expected timeout near 1500ms, got ${dt.toFixed(1)} ms`);
});

test('4. Multi-process Node child setInterval killed by 2000ms deadline', async () => {
  const t0 = performance.now();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)']);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 2000);
  await new Promise((resolve) => child.once('exit', resolve));
  clearTimeout(timer);
  const dt = performance.now() - t0;
  assert.equal(timedOut, true);
  assert.ok(dt >= 1950, `expected virtual deadline >= 1950ms, got ${dt.toFixed(1)} ms`);
});

test('5. Real loopback HTTP stall timeout (client aborts stalled server at 1200ms)', async () => {
  const srv = http.createServer((_req, _res) => { /* intentionally stall */ });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const t0 = performance.now();
  let aborted = false;
  try {
    await fetch(`http://127.0.0.1:${port}/stall`, { signal: AbortSignal.timeout(1200) });
  } catch (err) {
    aborted = err.name === 'TimeoutError' || err.name === 'AbortError';
  } finally {
    srv.close();
  }
  const dt = performance.now() - t0;
  assert.equal(aborted, true);
  assert.ok(dt >= 1150, `expected virtual HTTP stall >= 1150ms, got ${dt.toFixed(1)} ms`);
});

test('6. Event-order invariant: 400ms timer fires strictly before 800ms timer', async () => {
  const order = [];
  const t0 = performance.now();
  await Promise.all([
    delay(800).then(() => order.push(['B', performance.now() - t0])),
    delay(400).then(() => order.push(['A', performance.now() - t0])),
  ]);
  assert.deepEqual(order.map((x) => x[0]), ['A', 'B']);
  assert.ok(order[0][1] >= 380 && order[1][1] >= 780, `order timings: ${JSON.stringify(order)}`);
});
