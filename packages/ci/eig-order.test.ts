// Unit + deterministic replay benchmark tests for EIG/ms fail-fast ordering.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  benchmarkEigReplay,
  laplaceFailureRate,
  matchesChangedFiles,
  orderByEig,
  scoreEigCandidates,
  type EigCandidate,
  type EigReplayCase,
} from './eig-order.ts';

test('laplaceFailureRate smooths zero-history and historical failure rates cleanly', () => {
  // Prior: (0 + 1) / (0 + 1 + 10) = 1/11
  assert.ok(Math.abs(laplaceFailureRate(0, 0) - 1 / 11) < 1e-9);
  // High failure rate: (8 + 1) / (10 + 11) = 9/21
  assert.ok(Math.abs(laplaceFailureRate(8, 10) - 9 / 21) < 1e-9);
  // Clean history: (0 + 1) / (100 + 11) = 1/111
  assert.ok(Math.abs(laplaceFailureRate(0, 100) - 1 / 111) < 1e-9);
  // Higher failure rate beats lower failure rate
  assert.ok(laplaceFailureRate(5, 20) > laplaceFailureRate(0, 20));
});

test('matchesChangedFiles detects direct, stem-sibling, directory-sibling, and touchedFiles hits', () => {
  const c: EigCandidate = {
    id: 'packages/ci/eig-order.test.ts',
    durationMs: 500,
    touchedFiles: ['packages/ci/fast-gate.ts'],
  };
  assert.equal(matchesChangedFiles(c, ['packages/ci/eig-order.ts']), true);
  assert.equal(matchesChangedFiles(c, ['packages/ci/fast-gate.ts']), true);
  assert.equal(matchesChangedFiles(c, ['packages/ci/land.ts']), true);
  assert.equal(matchesChangedFiles(c, ['packages/db/index.ts']), false);
  assert.equal(matchesChangedFiles(c, []), false);
});

test('scoreEigCandidates ranks high-failure-rate fast touched checks first with deterministic ties', () => {
  const candidates: readonly EigCandidate[] = [
    { id: 'packages/slow/heavy.test.ts', durationMs: 60_000, failures: 0, runs: 80 },
    { id: 'packages/ci/eig-order.test.ts', durationMs: 400, failures: 2, runs: 20 },
    { id: 'packages/db/migrate.test.ts', durationMs: 12_000, failures: 4, runs: 20 },
    { id: 'packages/fast/flaky-canary.test.ts', durationMs: 250, failures: 6, runs: 10 },
  ];
  const scored = scoreEigCandidates(candidates, { changedFiles: ['packages/ci/eig-order.ts'] });
  assert.equal(scored.length, 4);
  // Both fast flaky canary and fast changed-boosted eig-order beat slow tests by orders of magnitude
  assert.ok(scored[0] && scored[1] && scored[3]);
  assert.equal(scored[3].id, 'packages/slow/heavy.test.ts');
  assert.ok(scored[0].eigPerMs > scored[1].eigPerMs);
  assert.ok(scored[1].eigPerMs > (scored[2]?.eigPerMs ?? 0));

  const ordered = orderByEig(candidates, { changedFiles: ['packages/ci/eig-order.ts'] });
  assert.deepEqual(
    ordered.map((x) => x.id),
    scored.map((x) => x.id),
  );
  // Zero dropped tests
  assert.equal(new Set(ordered.map((x) => x.id)).size, candidates.length);
});

test('replay benchmark proves >= 50% wall-time savings on red runs, 0 ms green overhead, and 0 missed failures', () => {
  // Realistic 10-shard CI suite (~240 s total) where baseline runs expensive shards first
  const suite: readonly EigCandidate[] = [
    { id: 'packages/formal/rattle-suite.test.ts', durationMs: 68_000, failures: 0, runs: 120 },
    { id: 'packages/db/pg-integration.test.ts', durationMs: 54_000, failures: 1, runs: 120 },
    { id: 'packages/kit/crater.test.ts', durationMs: 45_000, failures: 0, runs: 120 },
    { id: 'packages/truth/mutants.test.ts', durationMs: 38_000, failures: 2, runs: 100 },
    { id: 'packages/deploy/swarm.test.ts', durationMs: 22_000, failures: 1, runs: 90 },
    { id: 'packages/gates/v2-structural.test.ts', durationMs: 4_500, failures: 7, runs: 60 },
    { id: 'packages/ci/eig-order.test.ts', durationMs: 600, failures: 5, runs: 30 },
    { id: 'packages/ci/early-red.test.ts', durationMs: 900, failures: 6, runs: 30 },
    { id: 'packages/testloop/ci-proof-gate.test.ts', durationMs: 800, failures: 4, runs: 25 },
    { id: 'bin/siso-fast-land.test.ts', durationMs: 1_200, failures: 3, runs: 25 },
  ];

  const cases: readonly EigReplayCase[] = [
    { name: 'red-pr-ci-eig', failingIds: ['packages/ci/eig-order.test.ts'], changedFiles: ['packages/ci/eig-order.ts'] },
    { name: 'red-pr-early-red', failingIds: ['packages/ci/early-red.test.ts'], changedFiles: ['packages/ci/early-red.ts'] },
    { name: 'red-pr-proof-gate', failingIds: ['packages/testloop/ci-proof-gate.test.ts'], changedFiles: ['packages/testloop/ci-proof-gate.ts'] },
    { name: 'red-pr-fast-land', failingIds: ['bin/siso-fast-land.test.ts'], changedFiles: ['bin/siso-fast-land.ts'] },
    { name: 'red-pr-v2-gate', failingIds: ['packages/gates/v2-structural.test.ts'], changedFiles: ['packages/gates/v2/engine.ts'] },
    { name: 'green-pr-1', failingIds: [], changedFiles: ['packages/ci/eig-order.ts'] },
    { name: 'green-pr-2', failingIds: [], changedFiles: ['packages/db/index.ts'] },
  ];

  // Compare even against baseline that ALSO stops on first red
  const benchVsStop = benchmarkEigReplay(suite, cases, { baselineStopOnFirstRed: true });
  assert.equal(benchVsStop.redCases, 5);
  assert.equal(benchVsStop.greenCases, 2);
  assert.equal(benchVsStop.missedFailures, 0, 'EIG ordering must have 0 false greens');
  assert.equal(benchVsStop.greenOverheadMs, 0, 'green PRs pay 0 ms extra cost');
  assert.ok(
    benchVsStop.redSavingsPct >= 50,
    `expected >= 50% red wall-time savings vs baseline first-red, got ${benchVsStop.redSavingsPct}%`,
  );

  // Compare against full-suite baseline (no early-red)
  const benchVsFull = benchmarkEigReplay(suite, cases, { baselineStopOnFirstRed: false });
  assert.equal(benchVsFull.missedFailures, 0);
  assert.equal(benchVsFull.greenOverheadMs, 0);
  assert.ok(
    benchVsFull.redSavingsPct >= 90,
    `expected >= 90% red wall-time savings vs full suite, got ${benchVsFull.redSavingsPct}%`,
  );
});
