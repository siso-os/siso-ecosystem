// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import {
  DEFAULT_COST_TABLE,
  discoverRepoTests,
  loadCostTable,
  mergeCosts,
  parseTimings,
  predictLptSkew,
  updateCostsTable,
} from './ci-costs.ts';

function makeRepo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ci-costs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseTimings parses siso-test, TAP, node --test spec, Vitest JSON, and Python unittest/pytest/ci-run logs', () => {
  const known = [
    'packages/a/fast.test.ts',
    'packages/a/tap.test.ts',
    'packages/a/tap-inline.test.ts',
    'packages/a/spec.test.ts',
    'packages/a/vitest.test.ts',
    'fleet/test_worker.py',
    'fleet/test_suite.py',
    'fleet/test_pytest.py',
  ];
  const sisoLog = [
    '2026-12-29T15:11:17.612Z PASS packages/a/fast.test.ts 1200 ms (--mode=cold)',
    '2026-12-29T15:11:18.612Z PASS packages/a/fast.test.ts 3400 ms (--mode=cold)',
    '2026-12-29T15:11:19.612Z PASS packages/a/fast.test.ts 1800 ms (--mode=cold)',
    'FAIL packages/a/fast.test.ts 99999 ms',
  ].join('\n');
  const tapLog = [
    'TAP version 13',
    'ok 1 - packages/a/tap.test.ts',
    '  ---',
    '  duration_ms: 4250.7',
    '  ...',
    'ok 2 - packages/a/tap-inline.test.ts # time=1.5s',
  ].join('\n');
  const specLog = '✔ packages/a/spec.test.ts (875.4ms)\n';
  const vitestJson = JSON.stringify({
    testResults: [
      { name: '/workspace/repo/packages/a/vitest.test.ts', startTime: 1000, endTime: 4250, status: 'passed' },
      { name: '/workspace/repo/packages/a/fast.test.ts', startTime: 1000, endTime: 99999, status: 'failed' },
    ],
  });
  const pyLog = [
    '[PASS] fleet/test_worker.py (2.35s)',
    '=== fleet/test_suite.py ===',
    'Ran 14 tests in 0.84s',
    '1.42s call fleet/test_pytest.py::test_alpha',
  ].join('\n');

  const parsed = parseTimings([sisoLog, tapLog, specLog, vitestJson, pyLog], known, '/workspace/repo');
  assert.deepEqual(parsed, {
    'fleet/test_pytest.py': 1420,
    'fleet/test_suite.py': 840,
    'fleet/test_worker.py': 2350,
    'packages/a/fast.test.ts': 1800,
    'packages/a/spec.test.ts': 875,
    'packages/a/tap-inline.test.ts': 1500,
    'packages/a/tap.test.ts': 4251,
    'packages/a/vitest.test.ts': 3250,
  });
});

test('mergeCosts sorts keys deterministically and supports direct, EMA, monotonic, seed, and prune modes', () => {
  const existing = { 'z.test.ts': 4000, 'a.test.ts': 1000, 'gone.test.ts': 5000 };
  const measured = { 'a.test.ts': 2000, 'z.test.ts': 2000 };
  const discovered = ['a.test.ts', 'b.test.ts', 'z.test.ts'];

  const direct = mergeCosts(existing, measured, { mode: 'direct', discoveredFiles: discovered, pruneMissing: true });
  assert.deepEqual(Object.keys(direct), ['a.test.ts', 'z.test.ts']);
  assert.deepEqual(direct, { 'a.test.ts': 2000, 'z.test.ts': 2000 });

  const ema = mergeCosts(existing, measured, { mode: 'ema', alpha: 0.25, discoveredFiles: discovered, pruneMissing: true });
  assert.deepEqual(ema, { 'a.test.ts': 1250, 'z.test.ts': 3500 });

  const monotonic = mergeCosts(existing, measured, {
    mode: 'ema', alpha: 0.5, monotonic: true, discoveredFiles: discovered, pruneMissing: true, seedUnknownMs: 500,
  });
  assert.deepEqual(monotonic, { 'a.test.ts': 1500, 'b.test.ts': 500, 'z.test.ts': 4000 });
});

test('predictLptSkew reports uncovered files and demonstrates skew improvement after weighting heavy tests', () => {
  const files = ['heavy1.test.ts', 'heavy2.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];
  const weighted = predictLptSkew(files, {
    'heavy1.test.ts': 80_000,
    'heavy2.test.ts': 75_000,
    'a.test.ts': 2000,
    'b.test.ts': 2000,
    'c.test.ts': 1500,
    'd.test.ts': 1500,
  }, 2);
  assert.equal(weighted.uncoveredFiles, 0);
  assert.equal(weighted.coveragePct, 100);
  assert.ok(weighted.skewRatio <= 1.05, `expected balanced skew, got ${weighted.skewRatio}`);
  assert.deepEqual(weighted.shardLoadsMs.toSorted((a, b) => a - b), [80_500, 81_500]);

  const partial = predictLptSkew(files, { 'a.test.ts': 2000 }, 2);
  assert.equal(partial.coveredFiles, 1);
  assert.equal(partial.uncoveredFiles, 5);
});

test('CLI siso ci-costs writes deterministic sorted table and reports JSON schema', (t) => {
  const repo = makeRepo(t);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/heavy.test.ts'), '');
  writeFileSync(join(repo, 'src/light.test.ts'), '');
  const log = join(repo, 'ci.log');
  writeFileSync(log, 'PASS src/heavy.test.ts 60000 ms\nPASS src/light.test.ts 1200 ms\n');

  const cli = join(import.meta.dirname, '../../bin/siso.ts');
  const res = spawnSync(process.execPath, [cli, 'ci-costs', '--repo', repo, '--shards', '2', '--write', '--json', log], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = parseJson(res.stdout);
  assert.equal(isRecord(parsed) && parsed['schema'], 'siso.ci-costs/1');
  assert.equal(isRecord(parsed) && parsed['wrote'], true);
  assert.deepEqual(parseJson(readFileSync(join(repo, 'test-costs.json'), 'utf8')), {
    'src/heavy.test.ts': 60_000,
    'src/light.test.ts': 1200,
  });

  const dry = updateCostsTable({ repo, shards: 2 });
  assert.equal(dry.afterSkew.uncoveredFiles, 0);
});

test('Bedrock committed test-costs.json covers discovered tests and holds 8-shard LPT skew below 1.2x', () => {
  const root = join(import.meta.dirname, '../..');
  const costs = loadCostTable(join(root, DEFAULT_COST_TABLE));
  const files = discoverRepoTests(root);
  const skew = predictLptSkew(files, costs, 8);
  assert.ok(skew.coveragePct >= 95, `expected >= 95% coverage, got ${skew.coveragePct}% (${skew.uncoveredFiles} uncovered)`);
  assert.ok(skew.skewRatio < 1.2, `expected 8-shard LPT skew < 1.2x, got ${skew.skewRatio}x`);
  assert.ok((costs['packages/ui-verify/press/press-browser.test.ts'] ?? 0) >= 50_000);
  assert.ok((costs['packages/screen-check/screen-rules.test.ts'] ?? 0) >= 40_000);
});
