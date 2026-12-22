import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { timesTheMachine } from './siso-basics.ts';

const ROOT = join(import.meta.dirname, '..');
const TS = 'a/x.test.ts';
const PY = 'a/test_x.py';

const REFUSED: readonly (readonly [string, string])[] = [
  [TS, 'assert.ok(Date.now() - started < 3000, "resolves")'],
  [TS, 'assert.ok(performance.now() - t0 < 1_500);'],
  [TS, 'assert.ok(elapsed < 3_000, `took ${elapsed} ms`);'],
  [TS, 'assert.ok(tookMs <= 2_000)'],
  [TS, 'assert.ok(r.wallMs >= 0 && r.wallMs < 500, `deopt wallMs=${r.wallMs}`);'],
  [TS, 'assert.ok(took >= 20 && took < 400, `settled in ${took} ms`)'],
  ['a/x.spec.mjs', 'expect(Date.now() - start).toBeLessThan(200)'],
  ['a/x.test.tsx', 'expect(r.durationMs).toBeLessThanOrEqual(19_999);'],
  [PY, 'self.assertLess(time.monotonic() - t0, 5, out)'],
  [PY, "self.assertLess(s2['elapsed_ms'], 1500)"],
  [PY, 'self.assertLess(nested_elapsed, 5.0, f"x")'],
  [PY, 'self.assertLess((time.perf_counter() - t0) * 1000, 3000)   # generous'],
  ['a/x_test.py', 'assert time.time() - self.start < 19.5'],
];
const ALLOWED: readonly (readonly [string, string])[] = [
  ['a/x.ts', 'assert.ok(elapsed < 3_000)'], // not a test
  [TS, 'if (elapsed < 3_000) retry();'], // no assertion
  [TS, 'assert.ok(performance.now() - from < 20_000, "not left waiting")'], // only a hang takes that long
  [TS, 'assert.ok(elapsed < timeBudget(3_000));'],
  [TS, 'assert.ok(fault.delayMs >= 300 && fault.delayMs <= 2500);'], // data, not a measurement
  [TS, 'assert.ok(spentCpu < 5_500, `took ${spentCpu} ms of CPU`)'],
  [TS, 'assert.ok(Date.parse(signed.expiresAt) - Date.now() <= 5_000)'], // time left, not time spent
  [TS, "assert.equal(n, 1, 'elapsed < 500')"],
  [TS, 'assert.equal(tookMs, 500)'],
  [TS, 'assert.deepEqual([elapsed, 5], want)'],
  [TS, 'assert.ok(elapsed < 5 * MINUTE)'],
  [PY, 'self.assertLess(time.monotonic() - t, 30)'],
  [PY, 'self.assertLess(time.process_time() - t, 2)'],
  [PY, 'self.assertLess(len(x), 5)'],
  [PY, "self.assertLess(time.monotonic(), end, 'waited too long')"],
];

test('a short limit on elapsed time is told apart from everything that only looks like one', () => {
  assert.deepEqual(REFUSED.filter(([f, l]) => !timesTheMachine(f, l)), []);
  assert.deepEqual(ALLOWED.filter(([f, l]) => timesTheMachine(f, l)), []);
});

test('no test in this repository times the machine', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.test.*', '*.spec.*'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const bad = files.filter((f) => f !== 'bin/siso-basics-elapsed.test.ts' && !f.includes('/fixtures/'))
    .flatMap((f) => readFileSync(join(ROOT, f), 'utf8').split('\n').flatMap((l, i) => (timesTheMachine(f, l) ? [`${f}:${i + 1}`] : [])));
  assert.ok(files.length > 100);
  assert.deepEqual(bad, []);
});
