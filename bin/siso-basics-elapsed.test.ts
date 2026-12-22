import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runBasics, timesTheMachine } from './siso-basics.ts';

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
  [TS, "assert.ok(took['a'] === 1 && elapsed < 50)"],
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

test('a pull request is stopped at the line it adds, and not for one that was already there', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'siso-basics-elapsed-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const scanner = join(repo, '.git-no-secrets');
  writeFileSync(scanner, '#!/bin/sh\n[ "$1" = version ] && echo 8.0.0\nexit 0\n', { mode: 0o755 });
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (lines: readonly string[]): string => {
    writeFileSync(join(repo, 'x.test.ts'), `${lines.join('\n')}\n`);
    git('add', 'x.test.ts');
    git('commit', '-q', '-m', 'x');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const old = "assert.ok(elapsed < 5_000, 'it''s old');";
  const base = commit([old]);
  commit([old, 'assert.ok(ran);', 'assert.ok(elapsed < 3_000);']);
  const report = runBasics({ repo, base, gitleaksBin: scanner });
  assert.deepEqual([report.exit, report.errors], [1, []]);
  assert.deepEqual(report.findings.filter((f) => f.severity === 'error'), [{
    check: 'tests', severity: 'error', rule: 'tests/short-time-limit', file: 'x.test.ts', line: 3,
    message: 'a short limit on elapsed time fails on a busy machine, whatever the code does',
    fix: 'Check what happened, or count processor time or operations. To catch a hang, allow 20 seconds or more.',
  }]);
});

test('no test in this repository times the machine', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.test.*', '*.spec.*'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const bad = files.filter((f) => f !== 'bin/siso-basics-elapsed.test.ts' && !f.includes('/fixtures/'))
    .flatMap((f) => readFileSync(join(ROOT, f), 'utf8').split('\n').flatMap((l, i) => (timesTheMachine(f, l) ? [`${f}:${i + 1}`] : [])));
  assert.ok(files.length > 100);
  assert.deepEqual(bad, []);
});
