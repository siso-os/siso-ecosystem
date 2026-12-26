// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { mkdirSync } from 'node:fs';
import { formatSuiteScan, scanSuite, type SuiteScanReport } from './scan-suite.ts';
import {
  buildAudit, checkAuditBudget, checkBudgetRatchet, CI_BUDGET_SCHEMA, compareAudits, diagnoseText, formatAudit, parseTimingLog, speedAuditMain,
} from './speed-audit.ts';
import type { SpeedAuditReport } from './speed-audit.ts';

const TMP = mkdtempSync(join(tmpdir(), 'siso-speed-audit-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

test('diagnoseText flags all 8 physics killers with concrete floor and cut guidance', () => {
  const cases: readonly [string, string][] = [
    ['NESTED_META_RUNNER', "spawnSync('node', ['packages/truth/bin/siso-ach-mutate.ts'])"],
    ['SPAWN_STORM', 'spawnSync("a"); spawnSync("b"); runTs("c");'],
    ['EXTERNAL_INFRA_BOOT', 'docker run postgres:18 && quint verify'],
    ['RECURSIVE_TREE_COPY', 'cpSync(src, dst, { recursive: true })'],
    ['FULL_REPO_WALK', 'git log --all; readdirSync(root)'],
    ['COLD_COMPILER_OR_NPM', 'npm run verify && tsc --noEmit'],
    ['UNSIGNED_REPROOF', 'prove-anti-forge.ts check --live-unsigned'],
    ['SLEEP_OR_SERIAL_WAIT', 'setTimeout(fn, 500)'],
  ];
  for (const [want, sample] of cases) {
    const found = diagnoseText(sample, 5_000);
    assert.ok(found.some((f) => f.id === want), `expected ${want}, got ${found.map((f) => f.id).join(',')}`);
    assert.ok(found[0] && found[0].estFloorMs < 5_000);
  }
});

test('parseTimingLog extracts verify PASS/FAIL lines and per-test ms rows', () => {
  const rows = parseTimingLog('PASS typecheck 420 ms\nFAIL gates 4900 ms\n  18220 ms  (rc=0)  test/a.test.ts\n');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => [r.id, r.ms, r.exit]), [['typecheck', 420, 0], ['gates', 4900, 1], ['test/a.test.ts', 18220, 0]]);
});

test('buildAudit, compareAudits, --save/--compare, and --fail-on-regression detect speedups and regressions', () => {
  const repo = mkdtempSync(join(TMP, 'repo-'));
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
  writeFileSync(join(repo, 'slow.test.ts'), 'spawnSync("a"); spawnSync("b"); spawnSync("c");\n');
  const prev = buildAudit(repo, [
    { id: 'slow.test.ts', kind: 'test', ms: 10_000, exit: 0 },
    { id: 'fast.test.ts', kind: 'test', ms: 50, exit: 0 },
  ], { warnMs: 100, hotMs: 1000 });
  assert.equal(prev.counts.hot, 1);
  assert.equal(prev.counts.fast, 1);
  assert.ok(prev.items[0]?.causes.some((c) => c.id === 'SPAWN_STORM'));
  const curr = buildAudit(repo, [
    { id: 'slow.test.ts', kind: 'test', ms: 400, exit: 0 },
    { id: 'fast.test.ts', kind: 'test', ms: 600, exit: 0 },
  ], { warnMs: 100, hotMs: 1000, prev });
  assert.equal(curr.diff?.speedups.length, 1);
  assert.equal(curr.diff?.speedups[0]?.ratio, 25);
  assert.equal(curr.diff?.regressions.length, 1);
  assert.equal(curr.diff?.regressions[0]?.id, 'fast.test.ts');
  const txt = formatAudit(curr);
  assert.match(txt, /SPEEDUP slow\.test\.ts: 10000ms -> 400ms \(25x faster/);
  assert.match(txt, /REGRESS fast\.test\.ts: 50ms -> 600ms/);
  const baseFile = join(TMP, 'prev.json');
  writeFileSync(baseFile, `${JSON.stringify(prev)}\n`);
  const logFile = join(TMP, 'curr.log');
  writeFileSync(logFile, '  400 ms (rc=0) slow.test.ts\n  600 ms (rc=0) fast.test.ts\n');
  const outFile = join(TMP, 'saved.json');
  const rc = speedAuditMain(['--repo', repo, '--ci-log', logFile, '--compare', baseFile, '--save', outFile, '--fail-on-regression', '--json']);
  assert.equal(rc, 1, 'regression must fail closed with --fail-on-regression');
  const saved = JSON.parse(readFileSync(outFile, 'utf8')) as SpeedAuditReport;
  assert.equal(saved.diff?.regressions[0]?.id, 'fast.test.ts');
  assert.equal(compareAudits(prev.items, prev).regressions.length, 0);
});

test('speedAuditMain live-measures --measure-tests and --cmd cleanly on a disposable repo', () => {
  const repo = mkdtempSync(join(TMP, 'live-'));
  writeFileSync(join(repo, 'package.json'), '{"name":"live","version":"1.0.0"}\n');
  writeFileSync(join(repo, 'ok.test.ts'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('ok', () => { assert.equal(1, 1); });\n");
  const out = join(TMP, 'live-out.json');
  const rc = speedAuditMain(['--repo', repo, '--measure-tests', 'ok.test.ts', '--cmd', 'echo-hi=node -e console.log(1)', '--save', out]);
  assert.equal(rc, 0);
  const parsed = JSON.parse(readFileSync(out, 'utf8')) as SpeedAuditReport;
  assert.equal(parsed.items.length, 2);
  assert.ok(parsed.items.every((i) => i.exit === 0 && i.ms >= 0));
});

test('diagnoseText flags the expanded physics killers', () => {
  const cases: readonly [string, string][] = [
    ['BARREL_TAINT_ISOLATION', 'node --test --test-isolation=process a.test.ts'],
    ['UNPOOLED_DB_OR_DISK_TMP', 'await Cluster.start(); TMPDIR=/tmp pg_ctl start'],
    ['IMMUTABLE_REHASH_LOOP', 'verifyAssets(commitSha); verifyAssets(commitSha);'],
    ['SELF_RATE_LIMIT_OR_RETRY_SLEEP', 'if (res.status === 429) await sleep(60_000);'],
    ['HEAVY_IN_FAST_CLOCK', 'const b = await launchBrowser(); // chromium crucible'],
    ['FAKE_PROGRAM_BOOTS_NODE', "writeFileSync(join(bin, 'git'), '#!/usr/bin/env node\\nconsole.log(1)');"],
  ];
  for (const [want, sample] of cases) {
    const found = diagnoseText(sample, 10_000);
    assert.ok(found.some((f) => f.id === want), `expected ${want}, got ${found.map((f) => f.id).join(',')}`);
  }
});

// Catches: the three costs found in a large product's checks on 22 Dec 2026 going unnamed in the next repository, or named where they are fixed.
test('scanSuite names types stripped in every process, stand-ins that start Node and simulations the runner follows', () => {
  const repo = mkdtempSync(join(TMP, 'ci-costs-'));
  const put = (file: string, text: string): void => { mkdirSync(join(repo, file, '..'), { recursive: true }); writeFileSync(join(repo, file), text); };
  const found = (): string[] => scanSuite(repo).findings.map((f) => f.id);
  const costs = ['TYPES_STRIPPED_EVERY_PROCESS', 'FAKE_PROGRAM_BOOTS_NODE', 'PROMISES_TRACKED_BY_TEST_RUNNER'];
  put('package.json', '{"name":"c","version":"1.0.0","engines":{"node":">=24"},"scripts":{"test":"node --test"}}');
  for (let i = 0; i < 20; i++) put(`test/t${i}.test.ts`, 'export const v: number = 1;\n');
  put('.github/workflows/ci.yml', "jobs:\n  t:\n    paths: ['**/*.tsx']\n    with: { node-version: '24' }\n    run: bash ops/check.sh\n");
  put('ops/check.sh', 'node --test\n');
  assert.deepEqual(costs.filter((c) => found().includes(c)), [], 'Node 24 keeps stripped files itself');
  put('.github/workflows/ci.yml', readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8').replace("'24'", "'22'"));
  put('test/fake.test.ts', "writeFileSync('git', '#!/usr/bin/env node');\n");
  put('test/sim.test.ts', 'for (const scenario of scenarios) { await run(scenario); }\n');
  assert.deepEqual(costs.filter((c) => found().includes(c)), costs);
  put('ops/check.sh', 'NODE_OPTIONS=--require=kit/strip-cache.cjs node --test\n');
  put('test/fake.test.ts', "writeFileSync('git', '#!/bin/sh');\n");
  put('test/sim.test.ts', "const w = new Worker('./aside.ts');\nfor (const scenario of scenarios) { await run(scenario); }\n");
  assert.deepEqual(costs.filter((c) => found().includes(c)), [], 'fixed, so no longer named');
  put('ops/check.sh', 'node --test\n');
  const says = (where: string, workflow: string, engines: string): boolean => {
    for (const f of ['.nvmrc', '.node-version']) rmSync(join(repo, f), { force: true });
    if (where !== '') put(where, 'v22.18.0\n');
    put('.github/workflows/ci.yml', `jobs:\n  t:\n    run: bash ops/check.sh\n${workflow}`);
    put('package.json', JSON.stringify({ name: 'c', version: '1.0.0', engines: { node: engines }, scripts: { test: 'node --test' } }));
    return found().includes('TYPES_STRIPPED_EVERY_PROCESS');
  };
  const places = [says('.nvmrc', '', '>=24'), says('.node-version', '', '>=24'), says('', '', '>=22.18')];
  assert.deepEqual(places, [true, true, true], 'each place a version is said');
  const ci24 = says('', "    with: { node-version: '24' }\n", '>=22.18');
  assert.deepEqual([ci24, says('', '', 'any')], [false, false], 'what CI runs wins; unsaid is not 22');
});

test('scanSuite (--scan-suite) classifies buckets, barrel rescues, and structural killers statically', () => {
  const repo = mkdtempSync(join(TMP, 'xray-'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'xray-demo', version: '1.0.0',
    scripts: { typecheck: 'tsc --noEmit', test: 'node --test "test/**/*.test.ts"' },
  }));
  writeFileSync(join(repo, 'src/pure.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
  writeFileSync(join(repo, 'src/proc.ts'), "import { spawnSync } from 'node:child_process';\nexport const run = () => spawnSync('echo');\n");
  writeFileSync(join(repo, 'src/index.ts'), "export { add } from './pure.ts';\nexport { run } from './proc.ts';\n");
  writeFileSync(join(repo, 'test/pure.test.ts'), "import { add } from '../src/index.ts';\nexport const v = add(1, 2);\n");
  writeFileSync(join(repo, 'test/browser.test.ts'), '// chromium playwright e2e\n');
  writeFileSync(join(repo, 'test/db.test.ts'), '// Cluster.start() unpooled\n');
  writeFileSync(join(repo, 'test/rate.test.ts'), 'if (status === 429) await sleep(60000);\n');
  const rep = scanSuite(repo);
  assert.equal(rep.defaultTestFiles, 4);
  assert.equal(rep.buckets.pureFastUnit, 2);
  assert.equal(rep.buckets.browserE2e, 1);
  assert.equal(rep.buckets.dbUnpooled, 1);
  assert.equal(rep.isolation.barrelRescued, 1, 'pure test importing mixed barrel is rescued');
  const ids = new Set<string>(rep.findings.map((f) => f.id));
  for (const need of ['COLD_COMPILER_OR_NPM', 'HEAVY_IN_FAST_CLOCK', 'UNPOOLED_DB_OR_DISK_TMP',
    'BARREL_TAINT_ISOLATION', 'SELF_RATE_LIMIT_OR_RETRY_SLEEP']) {
    assert.ok(ids.has(need), `missing finding ${need}: ${[...ids].join(',')}`);
  }
  assert.match(formatSuiteScan(rep), /SUITE X-RAY.*barrelRescued=1/);
  const out = join(TMP, 'xray.json');
  assert.equal(speedAuditMain(['--repo', repo, '--scan-suite', '--save', out, '--json']), 0);
  const saved = JSON.parse(readFileSync(out, 'utf8')) as SuiteScanReport;
  assert.equal(saved.isolation.barrelRescued, 1);
});

test('--probe times the kit\'s TypeScript 7 on a repo that has no compiler of its own', (t) => {
  const repo = mkdtempSync(join(TMP, 'probe-'));
  const kit = mkdtempSync(join(TMP, 'kit-'));
  mkdirSync(join(kit, 'node_modules/@typescript/native/bin'), { recursive: true });
  writeFileSync(join(kit, 'node_modules/@typescript/native/bin/tsc'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(repo, 'tsconfig.json'), '{}');
  const out: string[] = [];
  t.mock.method(process.stdout, 'write', (s: string) => { out.push(s); return true; });
  speedAuditMain(['--repo', repo, '--probe', '--json'], kit);
  t.mock.restoreAll();
  assert.match(out.join(''), /probe:tsgo-warm/);
});

test('--budget enforces total and per-step ceilings and --ratchet-from rejects any loosened ceiling', (t) => {
  const repo = mkdtempSync(join(TMP, 'budget-'));
  writeFileSync(join(repo, 'package.json'), '{"name":"budget-demo","version":"1.0.0"}\n');
  const log = join(repo, 'ci.log');
  writeFileSync(log, 'PASS typecheck 4000 ms\nPASS oxlint 1200 ms\n');
  const prevBudget = join(repo, 'prev-budget.json');
  const tightBudget = join(repo, 'tight-budget.json');
  const looseBudget = join(repo, 'loose-budget.json');
  const base = {
    schema: CI_BUDGET_SCHEMA, maxPrMinutes: 10, maxCheckSeconds: 10, maxJobTimeoutMinutes: 15,
    maxStepSeconds: { typecheck: 5, oxlint: 3 },
  } as const;
  writeFileSync(prevBudget, JSON.stringify(base));
  writeFileSync(tightBudget, JSON.stringify({ ...base, maxCheckSeconds: 6, maxStepSeconds: { typecheck: 5, oxlint: 2 } }));
  writeFileSync(looseBudget, JSON.stringify({ ...base, maxCheckSeconds: 12, maxStepSeconds: { typecheck: 5 } }));

  // Exact boundary equality passes (both totalMs === limitMs and step ms === limitMs).
  const atEdge = buildAudit(
    repo,
    [
      { id: 'typecheck', kind: 'check', ms: 5000, exit: 0 },
      { id: 'oxlint', kind: 'check', ms: 3000, exit: 0 },
      { id: 'other', kind: 'check', ms: 2000, exit: 0 },
    ],
    { warnMs: 100, hotMs: 1000 },
  );
  assert.deepEqual(checkAuditBudget(atEdge, base), []);
  assert.deepEqual(checkBudgetRatchet(base, base), []);
  assert.deepEqual(checkBudgetRatchet({ ...base, maxCheckSeconds: 6 }, base), []);
  assert.equal(checkBudgetRatchet({ ...base, maxPrMinutes: 11 }, base)[0]?.field, 'maxPrMinutes');
  assert.equal(checkBudgetRatchet({ ...base, maxJobTimeoutMinutes: 16 }, base)[0]?.field, 'maxJobTimeoutMinutes');
  assert.deepEqual(
    checkBudgetRatchet({ ...base, maxStepSeconds: { typecheck: 6 } }, base).map((v) => v.field),
    ['maxStepSeconds.typecheck', 'maxStepSeconds.oxlint'],
  );

  // Within budget + strictly tighter ratchet passes exit 0 and formats PASS lines.
  const passOut = join(repo, 'pass.json');
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', tightBudget, '--ratchet-from', prevBudget, '--save', passOut, '--json']), 0);
  const passRep = JSON.parse(readFileSync(passOut, 'utf8')) as SpeedAuditReport;
  assert.deepEqual(passRep.budgetBreaches, []);
  assert.deepEqual(passRep.ratchetViolations, []);
  assert.match(formatAudit(passRep), /BUDGET: PASS[\s\S]*RATCHET: PASS/);

  // Loosened budget fails ratchet exit 1 and records/formats RATCHET FAIL lines.
  const looseOut = join(repo, 'loose.json');
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', looseBudget, '--ratchet-from', prevBudget, '--save', looseOut, '--json']), 1);
  const looseRep = JSON.parse(readFileSync(looseOut, 'utf8')) as SpeedAuditReport;
  assert.equal(looseRep.ratchetViolations?.length, 2);
  assert.match(formatAudit(looseRep), /RATCHET: FAIL \(2 loosened\)[\s\S]*RATCHET FAIL maxCheckSeconds: 10 -> 12[\s\S]*maxStepSeconds\.oxlint: 3 -> removed/);

  // Over step budget fails exit 1 and formats BUDGET BREACH line; --fail-over-ms fails independently of --measure-tests.
  writeFileSync(log, 'PASS typecheck 7000 ms\nPASS oxlint 1200 ms\n');
  const failOut = join(repo, 'fail.json');
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', prevBudget, '--save', failOut, '--json']), 1);
  const failRep = JSON.parse(readFileSync(failOut, 'utf8')) as SpeedAuditReport;
  assert.equal(failRep.budgetBreaches?.length, 1);
  assert.match(formatAudit(failRep), /BUDGET: FAIL \(1 breach\(es\)\)[\s\S]*BUDGET BREACH typecheck: 7000ms > 5000ms/);
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--fail-over-ms', '100', '--json']), 1);

  // --compare without --fail-on-regression returns 0 even on regressions.
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--compare', passOut, '--json']), 0);

  // Exact 30m cap passes; >30m cap fails with invalid budget bounds; --help prints budget flags.
  const cap30 = join(repo, 'cap30.json');
  writeFileSync(cap30, JSON.stringify({ ...base, maxPrMinutes: 30, maxJobTimeoutMinutes: 30 }));
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', cap30, '--json']), 1);
  writeFileSync(log, 'PASS typecheck 1000 ms\n');
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', cap30, '--json']), 0);

  const errLines: string[] = [];
  const outLines: string[] = [];
  t.mock.method(process.stderr, 'write', (s: string) => { errLines.push(s); return true; });
  t.mock.method(process.stdout, 'write', (s: string) => { outLines.push(s); return true; });
  assert.equal(speedAuditMain(['--help']), 0);
  const over30 = join(repo, 'over30.json');
  writeFileSync(over30, JSON.stringify({ ...base, maxPrMinutes: 31 }));
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', over30]), 1);
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--ratchet-from', prevBudget]), 2);
  const badBudget = join(repo, 'bad-budget.json');
  writeFileSync(badBudget, '{"schema":"wrong"}');
  assert.equal(speedAuditMain(['--repo', repo, '--ci-log', log, '--budget', badBudget]), 1);
  t.mock.restoreAll();
  assert.match(outLines.join(''), /--budget FILE.*--ratchet-from FILE/);
  assert.match(errLines.join(''), /speed-audit: invalid budget bounds/);
  assert.match(errLines.join(''), /speed-audit: expected siso\.ci-budget\/1/);
});
