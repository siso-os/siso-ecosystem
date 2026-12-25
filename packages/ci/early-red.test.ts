// Unit, integration, and planted-red tests for deterministic early-red runner wrapper.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import {
  earlyRedMain,
  formatEarlyRedReport,
  parseEarlyRedArgs,
  runEarlyRed,
  type EarlyRedExecutor,
  type EarlyRedTask,
} from './early-red.ts';

const NODE = process.execPath;

test('runEarlyRed executes high-EIG/ms planted-red first, skips remaining expensive shards, and NEVER returns ok', async () => {
  const executed: string[] = [];
  const tasks: readonly EarlyRedTask[] = [
    { id: 'slow-shard-1', argv: [NODE, '-e', 'process.exit(0)'], durationMs: 60_000, failures: 0, runs: 50 },
    { id: 'slow-shard-2', argv: [NODE, '-e', 'process.exit(0)'], durationMs: 50_000, failures: 0, runs: 50 },
    { id: 'fast-planted-red', argv: [NODE, '-e', 'process.exit(1)'], durationMs: 200, failures: 5, runs: 10 },
  ];

  const runner: EarlyRedExecutor = async (task) => {
    executed.push(task.id);
    if (task.id === 'fast-planted-red') {
      return { ok: false, code: 1, signal: null, error: null, output: 'PLANTED_RED_DIAGNOSTIC: assertion failed at line 42\n' };
    }
    return { ok: true, code: 0, signal: null, error: null, output: 'ok\n' };
  };

  const summary = await runEarlyRed(tasks, { concurrency: 1, failFastBudgetMs: 0, runner });
  assert.equal(summary.ok, false, 'planted-red MUST fail and NEVER return ok=true');
  assert.equal(summary.shortCircuited, true);
  assert.equal(summary.firstRedId, 'fast-planted-red');
  assert.deepEqual(executed, ['fast-planted-red'], 'expensive shards must be skipped once hard red is proved');
  assert.equal(summary.savedEstimatedMs, 110_000);

  const failed = summary.results.find((r) => r.id === 'fast-planted-red');
  assert.ok(failed);
  assert.equal(failed.status, 'fail');
  assert.match(failed.output, /PLANTED_RED_DIAGNOSTIC/);

  const skipped = summary.results.filter((r) => r.status === 'skipped');
  assert.equal(skipped.length, 2);
  assert.ok(skipped.every((r) => r.ok === false));

  const report = formatEarlyRedReport(summary);
  assert.match(report, /PLANTED_RED_DIAGNOSTIC/);
  assert.match(report, /RED first=fast-planted-red/);
});

test('runEarlyRed cancels in-flight expensive real child process when concurrent planted-red fails', async () => {
  // Real child processes: one fails immediately with diagnostic stderr; another blocks waiting on stdin until SIGTERM.
  const tasks: readonly EarlyRedTask[] = [
    {
      id: 'packages/ci/fast-red.test.ts',
      argv: [NODE, '-e', 'process.stderr.write("HARD_RED_FAILURE: broken invariant\\n"); process.exit(1);'],
      durationMs: 100,
      failures: 4,
      runs: 10,
    },
    {
      id: 'packages/formal/slow-expensive.test.ts',
      argv: [NODE, '-e', 'process.on("SIGTERM", () => process.exit(143)); process.stdin.resume();'],
      durationMs: 70_000,
      failures: 0,
      runs: 100,
    },
    {
      id: 'packages/db/queued-expensive.test.ts',
      argv: [NODE, '-e', 'process.exit(0)'],
      durationMs: 90_000,
      failures: 0,
      runs: 100,
    },
  ];

  const summary = await runEarlyRed(tasks, { concurrency: 2, failFastBudgetMs: 0, taskTimeoutMs: 15_000 });
  assert.equal(summary.ok, false, 'planted-red child MUST never exit green');
  assert.equal(summary.shortCircuited, true);
  assert.equal(summary.firstRedId, 'packages/ci/fast-red.test.ts');
  assert.ok(summary.wallMs < 5_000, `expected early-red wall time < 5000 ms, got ${summary.wallMs} ms`);
  assert.ok(summary.savedEstimatedMs >= 80_000, `expected >= 80s estimated savings, got ${summary.savedEstimatedMs} ms`);

  const redRes = summary.results.find((r) => r.id === 'packages/ci/fast-red.test.ts');
  assert.ok(redRes);
  assert.equal(redRes.status, 'fail');
  assert.equal(redRes.code, 1);
  assert.match(redRes.output, /HARD_RED_FAILURE: broken invariant/);

  const slowRes = summary.results.find((r) => r.id === 'packages/formal/slow-expensive.test.ts');
  assert.ok(slowRes);
  assert.equal(slowRes.status, 'cancelled');
  assert.equal(slowRes.ok, false);

  const queuedRes = summary.results.find((r) => r.id === 'packages/db/queued-expensive.test.ts');
  assert.ok(queuedRes);
  assert.equal(queuedRes.status, 'skipped');
  assert.equal(queuedRes.ok, false);
});

test('runEarlyRed passes all tasks cleanly on green run with zero short-circuit', async () => {
  const tasks: readonly EarlyRedTask[] = [
    { id: 'green-a', argv: [NODE, '-e', 'process.stdout.write("a-ok\\n")'], durationMs: 500 },
    { id: 'green-b', argv: [NODE, '-e', 'process.stdout.write("b-ok\\n")'], durationMs: 200 },
  ];
  const summary = await runEarlyRed(tasks, { concurrency: 2, failFastBudgetMs: 0 });
  assert.equal(summary.ok, true);
  assert.equal(summary.shortCircuited, false);
  assert.equal(summary.firstRedId, null);
  assert.equal(summary.savedEstimatedMs, 0);
  assert.equal(summary.results.length, 2);
  assert.ok(summary.results.every((r) => r.status === 'pass' && r.ok === true));
});

test('earlyRedMain CLI parses --spec, --fail-fast-budget, emits JSON, and exits 1 on planted red', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-early-red-'));
  try {
    const specFile = join(dir, 'tasks.json');
    writeFileSync(
      specFile,
      JSON.stringify([
        { id: 'expensive-ok', cmd: `${NODE} -e "process.exit(0)"`, durationMs: 60_000, failures: 0, runs: 80 },
        { id: 'planted-fail', cmd: `${NODE} -e "process.exit(1)"`, durationMs: 150, failures: 3, runs: 5 },
      ]),
    );
    const parsed = parseEarlyRedArgs(['--spec', specFile, '--fail-fast-budget', '0', '--concurrency', '1', '--json'], dir);
    assert.equal(parsed.tasks.length, 2);
    assert.equal(parsed.failFastBudgetMs, 0);

    let stdout = '';
    let stderr = '';
    const exit = await earlyRedMain(
      ['--spec', specFile, '--fail-fast-budget', '0', '--concurrency', '1', '--json'],
      dir,
      (s) => { stdout += s; },
      (s) => { stderr += s; },
    );
    assert.equal(stderr, '');
    assert.equal(exit, 1, 'CLI MUST exit 1 on planted red, NEVER 0');
    const parsedOut = parseJson(stdout) as { ok: boolean; firstRedId: string; shortCircuited: boolean };
    assert.equal(parsedOut.ok, false);
    assert.equal(parsedOut.firstRedId, 'planted-fail');
    assert.equal(parsedOut.shortCircuited, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseEarlyRedArgs rejects shell operators and invalid --fail-fast-budget', () => {
  assert.throws(() => parseEarlyRedArgs(['--cmd', 'node -e "1" || true']), /unquoted shell operator/);
  assert.throws(() => parseEarlyRedArgs(['--cmd', 'node -v', '--fail-fast-budget', '-5']), /non-negative integer/);
  assert.throws(() => parseEarlyRedArgs([]), /provide at least one/);
});
