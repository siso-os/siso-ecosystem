// The verdict is pure, so planted slow / bloated / failing metrics must each be named by ID; then the two cheapest real
// benchmarks run against this repo and must measure real wall time with a clean exit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { timeBudget } from '../../test-support/time-budget.ts';
import { evaluateBudgets, loadBudgets, parseBudgets, percentile, runBenchmarks, tokensOf, wordTokensOf } from './index.ts';
import type { BenchResult, Budget } from './index.ts';

const ROOT = resolve(dirname(import.meta.filename), '../..');

const budget = (id: string, over: Partial<Budget> = {}): Budget => ({
  id, argv: ['node', '--version'], files: [], warmup: 0, maxP50Ms: 500, maxP95Ms: 800, maxBytes: 4000, maxTokens: 1000, ...over,
});
const result = (id: string, over: Partial<BenchResult> = {}): BenchResult => ({
  id, runs: 3, samplesMs: [100, 110, 120], minMs: 100, p50Ms: 110, p95Ms: 120, exitCode: 0, bytes: 400, tokens: 100, wordTokens: 80, ...over,
});

test('clean metrics pass with zero regressions', () => {
  assert.deepEqual(evaluateBudgets([result('a'), result('b')], [budget('a'), budget('b')]), []);
});

test('a planted 2400 ms p50 against a 500 ms budget fails naming the ID and the delta', () => {
  const regs = evaluateBudgets([result('ok'), result('slow', { p50Ms: 2400, p95Ms: 2500 })], [budget('ok'), budget('slow')]);
  assert.deepEqual(regs.map((r) => [r.id, r.metric, r.stat, r.measured, r.budget, r.delta]), [
    ['slow', 'ms', 'p50', 2400, 500, 1900],
    ['slow', 'ms', 'p95', 2500, 800, 1700],
  ]);
});

test('the multiplier relaxes millisecond budgets only', () => {
  const slow = result('slow', { p50Ms: 900, p95Ms: 1000, tokens: 1200 });
  const regs = evaluateBudgets([slow], [budget('slow')], 2);
  assert.deepEqual(regs.map((r) => [r.metric, r.delta]), [['tokens', 200]]);
  assert.throws(() => evaluateBudgets([slow], [budget('slow')], 0), /multiplier/);
});

test('planted token bloat fails on tokens and bytes', () => {
  const regs = evaluateBudgets([result('fat', { bytes: 40_000, tokens: tokensOf(40_000) })], [budget('fat')]);
  assert.deepEqual(regs.map((r) => [r.id, r.metric, r.measured, r.budget, r.delta]), [
    ['fat', 'tokens', 10_000, 1000, 9000],
    ['fat', 'bytes', 40_000, 4000, 36_000],
  ]);
});

test('a planted non-zero exit fails even when fast and small', () => {
  const regs = evaluateBudgets([result('broken', { exitCode: 2 })], [budget('broken')]);
  assert.deepEqual(regs, [{ id: 'broken', metric: 'exit', stat: 'exit', measured: 2, budget: 0, delta: 2 }]);
});

test('a result with no budget is a breach, never a silent pass', () => {
  assert.equal(evaluateBudgets([result('ghost')], [])[0]?.id, 'ghost');
});

test('percentile, token estimates and budget parsing are exact', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentile([1, 2, 3, 4], 0.95), 4);
  assert.equal(percentile([], 0.5), 0);
  assert.equal(tokensOf(9), 3);
  assert.equal(wordTokensOf(' one two  three '), 4);
  assert.throws(() => parseBudgets({ schema: 'x', benchmarks: [] }), /schema/);
  assert.throws(() => parseBudgets({ schema: 'siso.bench-budgets/1', benchmarks: [{ id: 'a', maxP50Ms: 1 }] }), /exactly one/);
  const shipped = loadBudgets(resolve(ROOT, 'packages/bench/budgets.json'));
  const ids = ['ast-grep-1f', 'oxlint-1f', 'oxlint-repo', 'tsgo-warm', 'unit-test-1f', 'verify-skills', 'reason-cold', 'boot-payload'];
  assert.deepEqual(shipped.map((b) => b.id), ids);
  assert.equal(shipped.find((b) => b.id === 'tsgo-warm')?.warmup, 1);
});

test('real ast-grep-1f and oxlint-1f run clean in this repo with measured wall time', () => {
  const chosen = loadBudgets(resolve(ROOT, 'packages/bench/budgets.json')).filter((b) => b.id === 'ast-grep-1f' || b.id === 'oxlint-1f');
  const results = runBenchmarks(chosen, { root: ROOT, runs: 2 });
  assert.deepEqual(results.map((r) => r.id), ['ast-grep-1f', 'oxlint-1f']);
  for (const r of results) {
    assert.equal(r.exitCode, 0, `${r.id} exit`);
    assert.equal(r.runs, 2);
    assert.ok(r.minMs > 0 && r.p50Ms > 0 && r.p95Ms >= r.p50Ms, `${r.id} measured ${r.p50Ms} ms`);
  }
  // Generous multiplier: the test proves measurement and exit, not the host's load; the CLI enforces the tight floors.
  assert.deepEqual(evaluateBudgets(results, chosen, timeBudget(10)), []);
});

test('file and command measurements use the supplied monotonic clock', () => {
  let tick = 0;
  const measured = runBenchmarks([budget('version'), budget('file', { argv: [], files: ['package.json'] })],
    { root: ROOT, runs: 1, nowMs: () => tick += 7 });
  assert.deepEqual(measured.map(r => [r.exitCode, r.samplesMs]), [[0, [7]], [0, [7]]]);
  assert.throws(() => runBenchmarks([], { root: ROOT, timeoutMs: 0 }), /positive integer/);
});
