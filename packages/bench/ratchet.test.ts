// Planted-bug & end-to-end proofs for Bedrock's monotonic infra/NAT/CI/cache/conflict-magnet ratchet layer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  RATCHET_SCHEMA, benchAllCategoryIds, benchInfraCategories, benchUnits, compareRatchet, evaluateRatchet,
  formatRatchetTable, loadRatchetRegistry, loadTelemetryMetrics, parseRatchetRegistry, probeRepoMetrics,
  saveRatchetRegistry, updateRatchet,
} from './index.ts';
import type { RatchetEntry, RatchetRegistry } from './index.ts';

const REPO_ROOT = resolve(dirname(import.meta.filename), '../..');
const REGISTRY_PATH = join(REPO_ROOT, 'packages/bench/infra-ratchets.json');
const CLI_PATH = join(REPO_ROOT, 'bin/siso-bench.ts');

function makeTmp(t: TestContext, prefix = 'siso-ratchet-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const EXPECTED_IDS = [
  'net.cloud_nat_gb_per_day',
  'net.cloud_nat_gb_per_boot',
  'net.cloud_spend_gbp_per_day',
  'ci.settle_delay_ms',
  'ci.ready_to_merged_p50_s',
  'ci.first_green_to_merged_p50_s',
  'ci.static_cache_hit_pct',
  'ci.test_cas_hit_pct',
  'ci.remote_fail_waste_pct',
  'repo.registry_monolith_bytes',
  'repo.gates_monolith_bytes',
  'repo.hardcoded_migration_lists',
  'repo.contract_global_full_trigger',
  'repo.pr_conflict_rate_pct',
  'ops.truth_ledger_wall_ms',
  'ops.split_lease_slug_count',
] as const;

test('committed infra-ratchets.json registers all 16 generic metrics and passes live repo probes', () => {
  for (const cat of ['network-bandwidth', 'ci-flow-and-cache', 'conflict-magnets'] as const) {
    assert.ok(Object.hasOwn(benchInfraCategories, cat), `missing infra category ${cat}`);
    assert.ok(benchAllCategoryIds.includes(cat), `missing in allCategoryIds ${cat}`);
  }
  for (const unit of ['GB/day', 'GB/boot', 'GBP/day', 's', 'bytes'] as const) {
    assert.ok(benchUnits.includes(unit), `missing unit ${unit}`);
  }
  const reg = loadRatchetRegistry(REGISTRY_PATH);
  assert.equal(reg.schema, RATCHET_SCHEMA);
  assert.deepEqual(Object.keys(reg.benchmarks).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [...EXPECTED_IDS].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

  const measured = probeRepoMetrics(REPO_ROOT, reg.probes);
  for (const key of [
    'ci.settle_delay_ms', 'repo.registry_monolith_bytes', 'repo.gates_monolith_bytes',
    'repo.hardcoded_migration_lists', 'repo.contract_global_full_trigger',
  ]) {
    assert.equal(typeof measured[key], 'number', `missing repo metric ${key}`);
    assert.ok((measured[key] ?? -1) >= 0, `negative ${key}`);
  }
  const evaluation = evaluateRatchet(reg, measured);
  assert.equal(evaluation.ok, true, evaluation.regressions.join('\n'));
  assert.deepEqual(evaluation.regressions, []);
  assert.equal(evaluation.statuses['net.cloud_nat_gb_per_day'], 'skipped');
  assert.match(formatRatchetTable(reg, measured, evaluation.statuses), /repo\.registry_monolith_bytes/);
});

test('planted regressions fail in both lower-is-better and higher-is-better directions', () => {
  const reg = loadRatchetRegistry(REGISTRY_PATH);
  const natEntry = reg.benchmarks['net.cloud_nat_gb_per_day'];
  const casEntry = reg.benchmarks['ci.test_cas_hit_pct'];
  const settleEntry = reg.benchmarks['ci.settle_delay_ms'];
  assert.ok(natEntry && casEntry && settleEntry);

  assert.equal(compareRatchet(natEntry, 95.0), 'regressed');
  assert.equal(compareRatchet(settleEntry, 180001), 'regressed');
  assert.equal(compareRatchet(casEntry, 10.0), 'regressed');

  const planted = {
    ...probeRepoMetrics(REPO_ROOT, reg.probes),
    'net.cloud_nat_gb_per_day': 95.0,
    'ci.settle_delay_ms': 180001,
    'ci.static_cache_hit_pct': 30.0,
    'ci.test_cas_hit_pct': 10.0,
    'repo.hardcoded_migration_lists': 4,
  };
  const result = evaluateRatchet(reg, planted);
  assert.equal(result.ok, false);
  assert.equal(result.regressions.length, 5, result.regressions.join('\n'));
  for (const id of [
    'net.cloud_nat_gb_per_day', 'ci.settle_delay_ms', 'ci.static_cache_hit_pct',
    'ci.test_cas_hit_pct', 'repo.hardcoded_migration_lists',
  ]) {
    assert.equal(result.statuses[id], 'regressed', id);
    assert.ok(result.regressions.some((r) => r.startsWith(`${id}:`)), id);
  }
  // Regression must never loosen currentBest.
  assert.equal(result.next.benchmarks['net.cloud_nat_gb_per_day']?.currentBest, natEntry.currentBest);
  assert.equal(result.next.benchmarks['ci.test_cas_hit_pct']?.currentBest, casEntry.currentBest);
});

test('ratchet tightens monotonically on improvement and never loosens on noise within tolerance', () => {
  const reg = loadRatchetRegistry(REGISTRY_PATH);
  const baseRepo = probeRepoMetrics(REPO_ROOT, reg.probes);
  const improved = {
    ...baseRepo,
    'net.cloud_nat_gb_per_day': 0.25,
    'ci.settle_delay_ms': 10000,
    'ci.test_cas_hit_pct': 88.5,
    'repo.registry_monolith_bytes': 0,
  };
  const win = evaluateRatchet(reg, improved);
  assert.equal(win.ok, true, win.regressions.join('\n'));
  assert.equal(win.statuses['net.cloud_nat_gb_per_day'], 'improved');
  assert.equal(win.statuses['ci.test_cas_hit_pct'], 'improved');
  assert.equal(win.next.benchmarks['net.cloud_nat_gb_per_day']?.currentBest, 0.25);
  assert.equal(win.next.benchmarks['ci.settle_delay_ms']?.currentBest, 10000);
  assert.equal(win.next.benchmarks['ci.test_cas_hit_pct']?.currentBest, 88.5);
  assert.equal(win.next.benchmarks['repo.registry_monolith_bytes']?.currentBest, 0);

  // Within tolerance (+8% on lower, -5% on higher): passes steady, but currentBest MUST NOT loosen.
  const noisy = evaluateRatchet(win.next, {
    ...improved,
    'net.cloud_nat_gb_per_day': 0.27,
    'ci.test_cas_hit_pct': 84.0,
  });
  assert.equal(noisy.ok, true, noisy.regressions.join('\n'));
  assert.equal(noisy.statuses['net.cloud_nat_gb_per_day'], 'steady');
  assert.equal(noisy.statuses['ci.test_cas_hit_pct'], 'steady');
  assert.equal(noisy.next.benchmarks['net.cloud_nat_gb_per_day']?.currentBest, 0.25);
  assert.equal(noisy.next.benchmarks['ci.test_cas_hit_pct']?.currentBest, 88.5);

  // Once tightened to 0.25, a regression to 0.30 (> +10%) must fail even though it beats original baseline 81.48.
  const regressedAfterTighten = evaluateRatchet(noisy.next, { ...improved, 'net.cloud_nat_gb_per_day': 0.3 });
  assert.equal(regressedAfterTighten.ok, false);
  assert.equal(regressedAfterTighten.statuses['net.cloud_nat_gb_per_day'], 'regressed');

  // Direct updateRatchet unit invariants.
  const lowerEntry: RatchetEntry = {
    category: 'network-bandwidth', unit: 'GB/day', direction: 'lower', mode: 'telemetry',
    tolerancePct: 10, baseline: 10, currentBest: 5, target10x: 1, target100x: 0.1, source: 'unit',
  };
  assert.equal(updateRatchet(lowerEntry, 4).currentBest, 4);
  assert.equal(updateRatchet(lowerEntry, 5.2).currentBest, 5);
  assert.throws(() => compareRatchet(lowerEntry, -1), /finite number >= 0/);
  assert.throws(() => compareRatchet(lowerEntry, Number.NaN), /finite number >= 0/);
});

test('missing repo probe fails closed while missing optional telemetry skips cleanly', (t) => {
  const reg = loadRatchetRegistry(REGISTRY_PATH);
  const partialRepo = probeRepoMetrics(REPO_ROOT, reg.probes);
  delete partialRepo['ci.settle_delay_ms'];
  const missingRepo = evaluateRatchet(reg, partialRepo);
  assert.equal(missingRepo.ok, false);
  assert.equal(missingRepo.statuses['ci.settle_delay_ms'], 'regressed');
  assert.ok(missingRepo.regressions.some((r) => r.includes('ci.settle_delay_ms: missing mandatory repo probe measurement')));
  assert.equal(missingRepo.statuses['net.cloud_nat_gb_per_day'], 'skipped');

  // Configurable repo probes on a disposable repo fixture.
  const repo = makeTmp(t, 'siso-ratchet-repo-');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'registry.json'), '{"a":1,"b":2}\n');
  writeFileSync(join(repo, 'src/scheduler.ts'), 'export const SETTLE_MS = 45_000;\n');
  writeFileSync(join(repo, 'src/mig-a.test.ts'), 'const FORWARD = ["001.sql"];\n');
  writeFileSync(join(repo, 'src/mig-b.test.ts'), 'const FORWARD = ["002.sql"];\n');
  writeFileSync(join(repo, 'src/impact.ts'), "const FULL = ['packages/contract/**'];\n");
  mkdirSync(join(repo, 'not-a-file'), { recursive: true });

  const probed = probeRepoMetrics(repo, {
    monolithPaths: [
      { metric: 'repo.registry_monolith_bytes', path: 'registry.json', required: true },
      { metric: 'repo.gates_monolith_bytes', path: 'absent-sharded.json' },
    ],
    settleDelay: { metric: 'ci.settle_delay_ms', path: 'src/scheduler.ts', pattern: 'SETTLE_MS\\s*=\\s*([0-9_]+)', required: true },
    migrationLists: {
      metric: 'repo.hardcoded_migration_lists',
      targets: [
        { path: 'src/mig-a.test.ts', pattern: 'const\\s+FORWARD\\s*=', required: true },
        { path: 'src/mig-b.test.ts', pattern: 'const\\s+FORWARD\\s*=', required: true },
      ],
    },
    globalFullTrigger: { metric: 'repo.contract_global_full_trigger', path: 'src/impact.ts', pattern: "'packages/contract/\\*\\*'", required: true },
  });
  assert.deepEqual(probed, {
    'repo.registry_monolith_bytes': 14,
    'repo.gates_monolith_bytes': 0,
    'ci.settle_delay_ms': 45000,
    'repo.hardcoded_migration_lists': 2,
    'repo.contract_global_full_trigger': 1,
  });

  // Fail-closed cases: missing required file, invalid regex, path escape, non-regular file.
  assert.throws(
    () => probeRepoMetrics(repo, { monolithPaths: [{ metric: 'm', path: 'missing.json', required: true }] }),
    /missing required file/,
  );
  assert.throws(
    () => probeRepoMetrics(repo, { settleDelay: { metric: 's', path: 'src/scheduler.ts', pattern: '[invalid' } }),
    /invalid regex/,
  );
  assert.throws(
    () => probeRepoMetrics(repo, { monolithPaths: [{ metric: 'm', path: '../outside.json' }] }),
    /escapes repo root/,
  );
  assert.throws(
    () => probeRepoMetrics(repo, { monolithPaths: [{ metric: 'm', path: 'not-a-file' }] }),
    /not a regular file/,
  );
  assert.throws(() => parseRatchetRegistry({ schema: 'wrong/1' }), /schema must be/);
});

test('telemetry ingestion parses spend.json, checks.jsonl, truth.json and CLI --ratchet enforces end-to-end', (t) => {
  const dir = makeTmp(t, 'siso-ratchet-tel-');
  assert.deepEqual(loadTelemetryMetrics(join(dir, 'nonexistent-dir')), {});

  writeFileSync(join(dir, 'spend.json'), JSON.stringify({
    days: { '2026-12-26': 1.5, '2026-12-27': 0.5 },
    net: { '2026-12-26': 3.6, '2026-12-27': 0.36 },
    boots: { '2026-12-26': 10, '2026-12-27': 2 },
  }));
  writeFileSync(join(dir, 'checks.jsonl'), [
    JSON.stringify({ ok: true, testCasHits: 9, testCasMisses: 1, staticCacheHits: 5, readyToMergedS: 300, firstGreenToMergedS: 40 }),
    JSON.stringify({ ok: false, testCasHits: 1, testCasMisses: 9, staticCacheHits: 0, readyToMergedS: 500, firstGreenToMergedS: 60 }),
  ].join('\n'));
  writeFileSync(join(dir, 'truth.json'), JSON.stringify({
    elapsedMs: 1850, leases: { splitSlugCount: 0 }, prs: { conflictRatePct: 1.5 },
  }));

  const tel = loadTelemetryMetrics(dir);
  assert.equal(tel['net.cloud_nat_gb_per_day'], 100);
  assert.equal(tel['net.cloud_nat_gb_per_boot'], 10);
  assert.equal(tel['net.cloud_spend_gbp_per_day'], 5.1);
  assert.equal(tel['ci.remote_fail_waste_pct'], 50);
  assert.equal(tel['ci.test_cas_hit_pct'], 50);
  assert.equal(tel['ci.static_cache_hit_pct'], 50);
  assert.equal(tel['ci.ready_to_merged_p50_s'], 400);
  assert.equal(tel['ci.first_green_to_merged_p50_s'], 50);
  assert.equal(tel['ops.truth_ledger_wall_ms'], 1850);
  assert.equal(tel['ops.split_lease_slug_count'], 0);
  assert.equal(tel['repo.pr_conflict_rate_pct'], 1.5);

  // Clean CLI --ratchet --check --json passes exit 0 end-to-end.
  const okRun = spawnSync(process.execPath, [CLI_PATH, '--ratchet', '--check', '--json'], { encoding: 'utf8' });
  assert.equal(okRun.status, 0, okRun.stderr);
  const okDoc = JSON.parse(okRun.stdout) as { schema: string; ok: boolean; regressions: string[]; measured: Record<string, number> };
  assert.equal(okDoc.schema, 'siso.bench-ratchet-report/1');
  assert.equal(okDoc.ok, true);
  assert.deepEqual(okDoc.regressions, []);
  assert.equal(typeof okDoc.measured['repo.registry_monolith_bytes'], 'number');

  // CLI --ratchet --check against regressed telemetry MUST fail exit 1 naming exact metrics.
  const failRun = spawnSync(process.execPath, [CLI_PATH, '--ratchet', '--check', '--json', '--telemetry-dir', dir], { encoding: 'utf8' });
  assert.equal(failRun.status, 1, failRun.stderr);
  const failDoc = JSON.parse(failRun.stdout) as { ok: boolean; regressions: string[] };
  assert.equal(failDoc.ok, false);
  assert.ok(failDoc.regressions.some((r) => r.startsWith('net.cloud_nat_gb_per_day:')));
  assert.ok(failDoc.regressions.some((r) => r.startsWith('ci.remote_fail_waste_pct:')));

  // CLI --ratchet --update tightens currentBest monotonically on a disposable copy.
  const copyPath = join(dir, 'ratchet-copy.json');
  const reg: RatchetRegistry = loadRatchetRegistry(REGISTRY_PATH);
  saveRatchetRegistry(copyPath, reg);
  const updRun = spawnSync(process.execPath, [CLI_PATH, '--ratchet', '--update', '--file', copyPath, '--json'], { encoding: 'utf8' });
  assert.equal(updRun.status, 0, updRun.stderr);
  const updated = loadRatchetRegistry(copyPath);
  const actualRegBytes = updated.benchmarks['repo.registry_monolith_bytes']?.currentBest ?? -1;
  assert.ok(actualRegBytes >= 0 && actualRegBytes <= (reg.benchmarks['repo.registry_monolith_bytes']?.currentBest ?? 0));
  assert.ok(readFileSync(copyPath, 'utf8').includes(RATCHET_SCHEMA));

  // Usage guards: --check + --update together exits 2; --update without --ratchet exits 2.
  assert.equal(spawnSync(process.execPath, [CLI_PATH, '--ratchet', '--check', '--update'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [CLI_PATH, '--update'], { encoding: 'utf8' }).status, 2);

  // Corrupt telemetry fails closed.
  const badDir = makeTmp(t, 'siso-ratchet-bad-tel-');
  writeFileSync(join(badDir, 'truth.json'), '{not-json');
  assert.throws(() => loadTelemetryMetrics(badDir));
});
