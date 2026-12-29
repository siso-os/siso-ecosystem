import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { TEST_VALUE_SCHEMA, rankAndPruneTests, runTestValueCli, type TestValueRecord } from './index.ts';

test('scores tests by 2-fold unique coverage + historical fault catches and flags strictly redundant zero-unique-value tests', () => {
  const records: TestValueRecord[] = [
    {
      test: 'packages/pay/charge.test.ts',
      coveredLines: ['pay.ts:1', 'pay.ts:2', 'pay.ts:3', 'pay.ts:4'],
      coveredBranches: ['pay.ts:2:T', 'pay.ts:2:F'],
      caughtFaults: ['SCAR-010', 'MUT-42'],
      durationMs: 120,
    },
    {
      test: 'packages/pay/refund.test.ts',
      coveredLines: ['pay.ts:1', 'pay.ts:5', 'pay.ts:6'],
      coveredBranches: ['pay.ts:5:T'],
      caughtFaults: [],
      durationMs: 80,
    },
    {
      test: 'packages/pay/duplicate-smoke.test.ts',
      coveredLines: ['pay.ts:1', 'pay.ts:2'],
      coveredBranches: ['pay.ts:2:T'],
      caughtFaults: [],
      durationMs: 950,
    },
    {
      test: 'packages/pay/empty-noop.test.ts',
      coveredLines: [],
      coveredBranches: [],
      caughtFaults: [],
      durationMs: 300,
    },
  ];

  const report = rankAndPruneTests(records);
  assert.equal(report.schema, TEST_VALUE_SCHEMA);
  assert.equal(report.totalTests, 4);
  assert.deepEqual(report.keptTests, ['packages/pay/charge.test.ts', 'packages/pay/refund.test.ts']);
  assert.deepEqual(report.redundantTests, ['packages/pay/duplicate-smoke.test.ts', 'packages/pay/empty-noop.test.ts']);
  assert.equal(report.estimatedSavedMs, 1250);
  assert.deepEqual(report.invariants, {
    coveragePreserved: true,
    branchesPreserved: true,
    faultsPreserved: true,
    uniqueFaultCatchersDropped: 0,
  });

  // Highest ranked test is the fault catcher.
  assert.equal(report.ranked[0]?.test, 'packages/pay/charge.test.ts');
  assert.equal(report.ranked[0]?.rank, 1);
  assert.equal(report.ranked[0]?.uniqueFaultCount, 2);

  const dup = report.ranked.find((r) => r.test === 'packages/pay/duplicate-smoke.test.ts');
  assert.ok(dup);
  assert.equal(dup.status, 'redundant');
  assert.deepEqual(dup.coveredBy, ['packages/pay/charge.test.ts']);
});

test('never drops a unique fault catcher even when its line/branch coverage is 100% subsumed by another test', () => {
  const records: TestValueRecord[] = [
    {
      test: 'packages/auth/broad.test.ts',
      coveredLines: ['auth.ts:1', 'auth.ts:2', 'auth.ts:3'],
      coveredBranches: ['auth.ts:2:T', 'auth.ts:2:F'],
      caughtFaults: [],
      durationMs: 100,
    },
    {
      test: 'packages/auth/scar-regression.test.ts',
      coveredLines: ['auth.ts:1', 'auth.ts:2'],
      coveredBranches: ['auth.ts:2:T'],
      caughtFaults: ['SCAR-AUTH-001'],
      durationMs: 400,
    },
    {
      test: 'packages/auth/count-only-catcher.test.ts',
      coveredLines: ['auth.ts:1'],
      coveredBranches: [],
      faultCatchCount: 1,
      durationMs: 500,
    },
  ];

  const report = rankAndPruneTests(records, { protectAllFaultCatchers: false });
  assert.deepEqual(report.redundantTests, []);
  assert.equal(report.keptTests.length, 3);
  assert.equal(report.invariants.uniqueFaultCatchersDropped, 0);
  assert.equal(report.invariants.faultsPreserved, true);
  assert.equal(report.invariants.coveragePreserved, true);
});

test('mutually-identical clone tests prune only the slower clone and preserve 100% of shared coverage', () => {
  const records: TestValueRecord[] = [
    {
      test: 'packages/core/clone-fast.test.ts',
      coveredLines: ['core.ts:10', 'core.ts:11'],
      coveredBranches: ['core.ts:10:T'],
      durationMs: 40,
    },
    {
      test: 'packages/core/clone-slow.test.ts',
      coveredLines: ['core.ts:10', 'core.ts:11'],
      coveredBranches: ['core.ts:10:T'],
      durationMs: 600,
    },
  ];

  const report = rankAndPruneTests(records);
  assert.deepEqual(report.keptTests, ['packages/core/clone-fast.test.ts']);
  assert.deepEqual(report.redundantTests, ['packages/core/clone-slow.test.ts']);
  assert.equal(report.estimatedSavedMs, 600);
  assert.equal(report.invariants.coveragePreserved, true);
  assert.equal(report.invariants.branchesPreserved, true);
});

test('pinned tests are never pruned and output is 100% deterministic regardless of input ordering', () => {
  const a: TestValueRecord[] = [
    { test: 'a.test.ts', coveredLines: ['x.ts:1', 'x.ts:2'], durationMs: 50 },
    { test: 'b.test.ts', coveredLines: ['x.ts:1'], durationMs: 500, pinned: true },
    { test: 'c.test.ts', coveredLines: ['x.ts:1'], durationMs: 250 },
  ];
  const r1 = rankAndPruneTests(a);
  const r2 = rankAndPruneTests([...a].toReversed());
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.keptTests, ['a.test.ts', 'b.test.ts']);
  assert.deepEqual(r1.redundantTests, ['c.test.ts']);
});

test('runTestValueCli outputs ranked JSON and exits 2 on missing input', (t) => {
  const dir = makeTmp(t);
  const file = join(dir, 'cov.json');
  writeFileSync(file, JSON.stringify([
    { test: 'a.test.ts', coveredLines: ['x.ts:1'], caughtFaults: ['F-1'], durationMs: 10 },
    { test: 'b.test.ts', coveredLines: ['x.ts:1'], durationMs: 100 },
  ]));
  const out: string[] = [], err: string[] = [];
  const code = runTestValueCli(['--input', file, '--json'], { out: (l) => { out.push(l); }, err: (l) => { err.push(l); } });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /"redundantTests": \[\s*"b\.test\.ts"/);
  assert.equal(runTestValueCli([], { out: () => {}, err: () => {} }), 2);
});
