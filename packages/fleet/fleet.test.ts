import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  appendFleetMetric,
  checkLeafWorktree,
  checkOrWriteRepoMap,
  globsOverlap,
  guardHeavySuiteRam,
  hookFilePath,
  type LeafScope,
  matchesAnyGlob,
  readAvailableRamBytes,
  readFleetMetrics,
  recommendedHostTier,
  runFleetTrain,
  spawnLeafWorktree,
  validateNewLeafScope,
} from './index.ts';
import { checkDispatchPreflight, shellQuote } from './dispatch-preflight.ts';
import { gitRun } from './worktree-spawn.ts';

function initTestRepo(dir: string): void {
  gitRun(['init', '-b', 'main'], dir);
  gitRun(['config', 'user.name', 'siso-fleet'], dir);
  gitRun(['config', 'user.email', 'fleet@localhost.invalid'], dir);
  mkdirSync(join(dir, 'packages/a'), { recursive: true });
  mkdirSync(join(dir, 'packages/b'), { recursive: true });
  writeFileSync(join(dir, 'packages/a/mod.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'packages/b/mod.ts'), 'export const b = 1;\n');
  gitRun(['add', '-A'], dir);
  gitRun(['commit', '-m', 'init'], dir);
  // Detach main checkout so compare-and-swap on refs/heads/main is clean
  gitRun(['checkout', '--detach', 'HEAD'], dir);
}

test('leaf scope rejects two patterns that both own fleet.test.ts', () => {
  const tests = 'packages/fleet/f*.test.ts', fleet = 'packages/fleet/fleet*.ts';
  const file = 'packages/fleet/fleet.test.ts';
  assert.ok(matchesAnyGlob(file, [tests]));
  assert.ok(matchesAnyGlob(file, [fleet]));
  assert.ok(globsOverlap(tests, fleet));
  assert.ok(globsOverlap(fleet, tests));

  const active: LeafScope = {
    schema: 'siso.leaf-scope/1', lane: 'tests', branch: 'tests', worktree: 'tests', createdAt: '2026-01-01T00:00:00Z',
    deliverables: 1, maxFiles: 1, effort: 'low', oneWayDoor: false, ownedGlobs: [tests],
  };
  const candidate = { ...active, lane: 'fleet', branch: 'fleet', worktree: 'fleet', ownedGlobs: [fleet] };
  assert.deepEqual(validateNewLeafScope(candidate, [active]).map((v) => v.code), ['OVERLAPPING_SCOPE']);
});

test('globsOverlap finds crossing wildcards and keeps existing conservative reservations in either order', () => {
  for (const [a, b] of [
    ['./src\\a*.spec.ts', 'src/abc*.ts'],
    ['src/a?c.ts', 'src/ab?.ts'],
    ['src/a*b.ts', 'src/ab.?s'],
    ['src/a*b*c.ts', 'src/ab*d*.ts'],
    ['src/a**/unit.ts', 'src/abc/x/*.ts'],
    ['*.ts', 'README.md'],
    ['src/a*.ts', 'src/a*.md'],
    ['src/[a].ts', 'src/[b].ts'],
    ['src/*.ts', 'src/sub/*.md'],
  ] as const) {
    assert.ok(globsOverlap(a, b), `${a} vs ${b}`);
    assert.ok(globsOverlap(b, a), `${b} vs ${a}`);
  }
});

test('globsOverlap leaves disjoint names available even when prefixes or extensions agree', () => {
  for (const [a, b] of [
    ['src/f*.test.ts', 'src/fleet*.spec.ts'],
    ['src/f*.ts', 'src/g*.ts'],
    ['src/f*.ts', 'src/fleet*.js'],
    ['src/f?x*.ts', 'src/foo*.ts'],
    ['src/f?.ts', 'src/fleet*.ts'],
    ['src/a*/unit.ts', 'src/abc/x/*.ts'],
    ['src/fleet.ts', 'src/fleet.test.ts'],
  ] as const) {
    assert.equal(globsOverlap(a, b), false, `${a} vs ${b}`);
    assert.equal(globsOverlap(b, a), false, `${b} vs ${a}`);
  }
});

test('file matching treats the path literally and keeps wildcard directory boundaries', () => {
  assert.equal(matchesAnyGlob('src/f*.ts', ['src/fleet*.ts']), false);
  assert.equal(matchesAnyGlob('src/a/b.ts', ['src/a?b.ts']), false);
  assert.equal(matchesAnyGlob('src/a/b.ts', ['src/a*.ts']), false);
  assert.ok(matchesAnyGlob('./src\\a\\b.ts', ['src/a**.ts']));
  assert.equal(matchesAnyGlob('src/f.ts', ['src/[f].ts']), false);
});

test('SCAR-002 scope & worktree-spawn: refuses overlapping globs, mega-scopes, high-effort mechanical, and _data/scratch', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'siso-fleet-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const wts = join(base, 'wts');
  mkdirSync(repo, { recursive: true });
  initTestRepo(repo);

  assert.equal(globsOverlap('packages/a/**', 'packages/a/sub/*.ts'), true);
  assert.equal(globsOverlap('packages/a/**', 'packages/b/**'), false);

  const leafA = spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-a', ownedGlobs: ['packages/a/**'] });
  assert.ok(existsSync(join(leafA.worktree, '.leaf-scope.json')));

  assert.throws(
    () => spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-overlap', ownedGlobs: ['packages/a/mod.ts'] }),
    /OVERLAPPING_SCOPE/,
  );
  assert.throws(
    () => spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-mega', ownedGlobs: ['packages/b/**'], deliverables: 3 }),
    /MEGA_SCOPE_DELIVERABLES/,
  );
  assert.throws(
    () => spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-wide', ownedGlobs: ['packages/b/**'], maxFiles: 25 }),
    /MEGA_SCOPE_FILES/,
  );
  assert.throws(
    () => spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-high', ownedGlobs: ['packages/b/**'], effort: 'high' }),
    /HIGH_EFFORT_MECHANICAL/,
  );
  assert.throws(
    () => spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-scratch', ownedGlobs: ['_data/scratch/foo/**'] }),
    /INVALID_OR_SCRATCH_GLOB/,
  );
  // --one-way-door explicitly permits effort: high
  const owd = spawnLeafWorktree({
    repoRoot: repo,
    worktreeRoot: wts,
    lane: 'lane-owd',
    ownedGlobs: ['packages/b/**'],
    effort: 'high',
    oneWayDoor: true,
  });
  assert.equal(owd.oneWayDoor, true);
});

test('leaf-guard: catches out-of-scope edits and hard-refuses heavy suites below 6 GiB RAM', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'siso-guard-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const wts = join(base, 'wts');
  mkdirSync(repo, { recursive: true });
  initTestRepo(repo);

  const leafA = spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-a', ownedGlobs: ['packages/a/**'] });
  writeFileSync(join(leafA.worktree, 'packages/a/mod.ts'), 'export const a = 2;\n');
  assert.equal(checkLeafWorktree(leafA.worktree, 'main').ok, true);

  writeFileSync(join(leafA.worktree, 'packages/b/mod.ts'), 'export const b = 999;\n');
  const bad = checkLeafWorktree(leafA.worktree, 'main');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.outOfScope, ['packages/b/mod.ts']);

  const lowRam = guardHeavySuiteRam(3.5 * 1024 ** 3);
  assert.equal(lowRam.ok, false);
  assert.match(lowRam.message, /LOW_RAM_REFUSE_HEAVY_IN_LEAF/);
  assert.equal(guardHeavySuiteRam(8 * 1024 ** 3).ok, true);
});

test('leaf RAM: the tighter of worker and host headroom decides, even on a large host', (t) => {
  const gib = 1024 ** 3;
  let worker = 2 * gib;
  t.mock.method(os, 'freemem', () => 8 * gib);
  const probe = t.mock.method(process, 'availableMemory', () => worker);
  const limited = guardHeavySuiteRam();
  assert.equal(limited.availableBytes, 2 * gib);
  assert.equal(limited.ok, false);
  assert.match(limited.message, /2\.00 GiB available, 6\.0 GiB required/);
  worker = 12 * gib;
  assert.equal(guardHeavySuiteRam().availableBytes, 8 * gib);
  worker = Number.POSITIVE_INFINITY;
  assert.ok(Number.isNaN(readAvailableRamBytes()));
  assert.equal(guardHeavySuiteRam().ok, false);
  probe.mock.mockImplementation(() => { throw new Error('unavailable'); });
  assert.ok(Number.isNaN(readAvailableRamBytes()));
  assert.equal(guardHeavySuiteRam().ok, false);
});

test('leaf RAM: malformed readings and requirements cannot authorize a suite', () => {
  const min = 6 * 1024 ** 3;
  for (const invalid of [NaN, Infinity, -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(guardHeavySuiteRam(invalid, min).ok, false);
    assert.equal(guardHeavySuiteRam(min, invalid).ok, false);
  }
  assert.equal(guardHeavySuiteRam(min - 1).ok, false);
  assert.match(guardHeavySuiteRam(0, min).message, /0\.00 GiB available/);
  assert.equal(guardHeavySuiteRam(min).ok, true);
});

test('fleet-train: lands 2 disjoint leaf worktrees in 1 consolidated verify run, advances main, and cleans up', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'siso-train-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const wts = join(base, 'wts');
  mkdirSync(repo, { recursive: true });
  initTestRepo(repo);

  const leafA = spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-a', ownedGlobs: ['packages/a/**'] });
  const leafB = spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-b', ownedGlobs: ['packages/b/**'] });
  writeFileSync(join(leafA.worktree, 'packages/a/mod.ts'), 'export const a = 42;\n');
  gitRun(['add', '-A'], leafA.worktree);
  gitRun(['commit', '-m', 'feat(a): 42'], leafA.worktree);

  writeFileSync(join(leafB.worktree, 'packages/b/mod.ts'), 'export const b = 99;\n');
  gitRun(['add', '-A'], leafB.worktree);
  gitRun(['commit', '-m', 'feat(b): 99'], leafB.worktree);

  const res = await runFleetTrain({
    repoRoot: repo,
    leafWorktrees: [leafA.worktree, leafB.worktree],
    verify: async (stageDir) => ({
      ok: existsSync(join(stageDir, 'packages/a/mod.ts')) && existsSync(join(stageDir, 'packages/b/mod.ts')),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.verifyRuns, 1);
  assert.deepEqual(res.landedLanes, ['lane-a', 'lane-b']);
  assert.notEqual(res.mainBefore, res.mainAfter);
  assert.equal(existsSync(leafA.worktree), false);
  assert.equal(existsSync(leafB.worktree), false);
});

test('fleet-train: preserves a leaf worktree that gained uncommitted edits before cleanup', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'siso-train-dirty-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const wts = join(base, 'wts');
  mkdirSync(repo, { recursive: true });
  initTestRepo(repo);

  const leafA = spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-dirty', ownedGlobs: ['packages/a/**'] });
  writeFileSync(join(leafA.worktree, 'packages/a/mod.ts'), 'export const a = 77;\n');
  gitRun(['add', '-A'], leafA.worktree);
  gitRun(['commit', '-m', 'feat(a): 77'], leafA.worktree);

  const res = await runFleetTrain({
    repoRoot: repo,
    leafWorktrees: [leafA.worktree],
    verify: async () => {
      // Simulate late untracked file written after leaf-guard ran
      writeFileSync(join(leafA.worktree, 'packages/a/late-wip.ts'), 'export const wip = true;\n');
      return { ok: true };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(existsSync(join(leafA.worktree, 'packages/a/late-wip.ts')), true, 'dirty leaf worktree must never be force-removed');
});

test('SCAR-004 map-gen: writes deterministic REPO-MAP.md and fails --check immediately on drift', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-mapgen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/alpha'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-os', version: '1.0.0', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'packages/alpha/index.ts'), '// Alpha domain engine\nexport const x = 1;\n');

  assert.equal(checkOrWriteRepoMap(dir, 'check').ok, false);
  const w = checkOrWriteRepoMap(dir, 'write');
  assert.equal(w.ok, true);
  assert.match(readFileSync(w.path, 'utf8'), /packages\/alpha\/index\.ts/);
  assert.ok(w.bytes > 100 && w.bytes < 4096);
  assert.equal(checkOrWriteRepoMap(dir, 'check').ok, true);

  mkdirSync(join(dir, 'packages/beta'), { recursive: true });
  writeFileSync(join(dir, 'packages/beta/index.ts'), '// Beta added\nexport const y = 2;\n');
  assert.equal(checkOrWriteRepoMap(dir, 'check').ok, false);
});

const READY = () => ({ status: 0, stdout: '{"data":{"decision":"ready","reasons":[]}}' });

test('SCAR-001 dispatch-preflight: hard-refuses blind remote dispatch, scratch double-work, missing bins, and forbidden model/seat pairs', () => {
  const blind = checkDispatchPreflight({
    targetHost: 'remote-box',
    model: 'model-high-cost',
    requiredPaths: ['/Users/user/Projects/siso-bedrock'],
    requiredBins: ['git', 'node'],
    briefText: 'Audit siso-bedrock on reserved-seat and build packages/foo inside _data/scratch/tmp',
    forbiddenPairs: [{ modelPattern: /high-cost/i, seatPattern: /reserved-seat/i, reason: 'do not burn reserved-seat on high-cost' }],
    capacityProbe: READY,
    pathExists: () => false,
    binExists: (b) => b === 'git',
  });
  assert.equal(blind.ok, false);
  const codes = new Set(blind.issues.map((i) => i.code));
  assert.ok(codes.has('TARGET_PATH_MISSING_ON_HOST'));
  assert.ok(codes.has('REQUIRED_BIN_MISSING'));
  assert.ok(codes.has('SCRATCH_DOUBLE_WORK_REFUSED'));
  assert.ok(codes.has('FORBIDDEN_MODEL_SEAT_PAIR'));

  const clean = checkDispatchPreflight({
    targetHost: 'remote-box',
    model: 'model-standard',
    requiredPaths: ['/Users/user/Projects/siso-bedrock'],
    requiredBins: ['git', 'node'],
    expectedHead: { repoPath: '/Users/user/Projects/siso-bedrock', shaPrefix: 'abc1234' },
    briefText: 'Edit packages/fleet in disjoint worktree',
    capacityProbe: READY,
    pathExists: () => true,
    binExists: () => true,
    readHeadSha: () => 'abc1234deadbeef',
  });
  assert.equal(clean.ok, true);

  assert.equal(shellQuote("a'b $(id) `rm`"), "'a'\\''b $(id) `rm`'");
  const staleHead = checkDispatchPreflight({
    targetHost: 'remote-box',
    model: 'model-standard',
    requiredPaths: ['/Users/user/Projects/siso-bedrock'],
    expectedHead: { repoPath: '/Users/user/Projects/siso-bedrock', shaPrefix: 'abc1234' },
    briefText: 'Edit packages/fleet in disjoint worktree',
    capacityProbe: READY,
    pathExists: () => true,
    binExists: () => true,
    readHeadSha: () => '9999999deadbeef',
  });
  assert.equal(staleHead.ok, false);
  assert.ok(staleHead.issues.some((i) => i.code === 'TARGET_HEAD_SHA_MISMATCH'));
});

test('dispatch preflight: a held host refuses by default, allowOverFloor is the only override, and local_only tenants never reach an off-host sink', () => {
  const held = { status: 3, stdout: '{"data":{"decision":"defer","reasons":["disk-floor"]}}' };
  const seen: string[][] = [];
  const probe = (argv: readonly string[]) => {
    seen.push([...argv]);
    return held;
  };
  const base = { targetHost: 'local', model: 'worker', briefText: 'recover disk', requiredPaths: ['/'], capacityProbe: probe };
  const refused = checkDispatchPreflight(base);
  assert.deepEqual(refused.issues.map((i) => [i.code, i.reasons]), [['CAPACITY_HOLD', ['disk-floor']]]);
  assert.deepEqual(seen[0]?.slice(0, 2), ['siso-disk', 'capacity']);
  const plain = checkDispatchPreflight({ ...base, capacityProbe: () => ({ status: 3, stdout: '{}' }) });
  assert.equal(plain.issues[0]?.message, 'Reduce concurrency or defer. Recheck disk and RAM on local.');
  const blind = { ...base, requiredPaths: [] };
  assert.deepEqual(checkDispatchPreflight(blind).issues.map((i) => i.code), ['BLIND_DISPATCH_NO_PATHS']);
  const budget = { jobs: 1, diskGiB: 1, ramGiB: 1 };
  assert.deepEqual(checkDispatchPreflight({ ...blind, capacity: budget }).issues.map((i) => i.code), ['CAPACITY_INVALID', 'BLIND_DISPATCH_NO_PATHS']);
  assert.equal(checkDispatchPreflight({ ...base, allowOverFloor: true }).ok, true);
  assert.equal(seen.length, 1, 'allowOverFloor never runs the capacity tool');

  const ready = { ...base, capacityProbe: READY };
  const tenant = { id: 'tenant-vn', residency: 'local_only' } as const;
  for (const location of ['cloud', 'unknown'] as const) {
    const refusedSink = checkDispatchPreflight({ ...ready, tenant, offloadSink: { host: 'gcp-spot-box', location } as never });
    assert.deepEqual(refusedSink.issues.map((i) => i.code), ['TENANT_LOCAL_ONLY_CLOUD_SINK']);
    assert.match(refusedSink.issues[0]?.message ?? '', /tenant "tenant-vn" is local_only \(Vietnam PDPL.*"gcp-spot-box"/);
  }
  assert.equal(checkDispatchPreflight({ ...ready, tenant, offloadSink: { host: 'localhost', location: 'on_host' } }).ok, true);
  const gcp = { host: 'gcp', location: 'cloud' } as const;
  assert.equal(checkDispatchPreflight({ ...ready, tenant: { id: 'acme', residency: 'cloud_ok' }, offloadSink: gcp }).ok, true);
  const unknown = { id: 'x', residency: 'bogus' as never };
  assert.equal(checkDispatchPreflight({ ...ready, tenant: unknown, offloadSink: gcp }).ok, false, 'an unknown residency is local_only');
  assert.equal(checkDispatchPreflight({ ...ready, allowOverFloor: true, tenant, offloadSink: gcp }).ok, false, 'no emergency override of the tenant wall');
});

test('bin/siso.ts: unified 1-command CLI help, usage error, gq023, and x delegation', (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const cli = join(repoRoot, 'bin/siso.ts');
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: siso <new\|check\|map\|ask\|query\|.*\|gq023\|ship\|release\|bench\|.*\|autoupdate\|collect-labs\|x>/);
  const bad = spawnSync(process.execPath, [cli, 'bogus'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  const unsourced = spawnSync(process.execPath, [cli, 'x', 'unsourced-numbers', '--check'], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(unsourced.status, 0);
  const tmpRepo = mkdtempSync(join(tmpdir(), 'siso-cli-gq-'));
  t.after(() => rmSync(tmpRepo, { recursive: true, force: true }));
  initTestRepo(tmpRepo);
  const gq = spawnSync(process.execPath, [cli, 'gq023', '--days', '14'], { cwd: tmpRepo, encoding: 'utf8' });
  assert.equal(gq.status, 2);
  assert.match(gq.stdout, /"schema": "siso\.gq023-meter\/1"/);
});

test('fleet-sync: wires BL-001 pre-commit hook and logs BL-006 fleet-metrics.jsonl + host sizing', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'siso-sync-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const wts = join(base, 'wts');
  mkdirSync(repo, { recursive: true });
  initTestRepo(repo);

  spawnLeafWorktree({ repoRoot: repo, worktreeRoot: wts, lane: 'lane-hook', ownedGlobs: ['packages/a/**'], installPreCommitHook: true });
  assert.equal(existsSync(hookFilePath(repo)), true);

  const mPath = join(base, 'ops', 'fleet-metrics.jsonl');
  appendFleetMetric(mPath, {
    schema: 'siso.fleet-metric/1',
    ts: '2026-12-10T04:00:00Z',
    lane: 'lane-hook',
    hostTier: 'remote-mini',
    filesTouched: 8,
    wallMs: 2400,
    peakRamMiB: 512,
    passed: true,
  });
  const rows = readFleetMetrics(mPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.lane, 'lane-hook');
  assert.equal(recommendedHostTier(8, false), 'laptop');
  assert.equal(recommendedHostTier(16, false), 'remote-mini');
  assert.equal(recommendedHostTier(4, true), 'spot-32g');
});

test('dispatch capacity: default-on, per-target budgets, structured reasons, one remote trip and no blind fallback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-capacity-'));
  const original = process.env['PATH'];
  t.after(() => { process.env['PATH'] = original; rmSync(dir, { recursive: true, force: true }); });
  const target = join(dir, "target ' data");
  mkdirSync(target);
  const input = { targetHost: 'local', model: 'worker', briefText: 'run tests', requiredPaths: [target] };
  const capacity = { jobs: 3, diskGiB: 1.5, ramGiB: 2 };
  const run = (targetHost = 'local') => checkDispatchPreflight({ ...input, targetHost, capacity });
  process.env['PATH'] = dir;
  assert.equal(checkDispatchPreflight(input).issues[0]?.code, 'CAPACITY_UNAVAILABLE', 'no budget given: the default budget is checked; no tool fails closed');
  assert.equal(checkDispatchPreflight({ ...input, allowOverFloor: true }).ok, true, 'emergency recovery dispatch skips the capacity check');
  assert.equal(run().issues[0]?.code, 'CAPACITY_UNAVAILABLE');
  const calls = join(dir, 'trips'), probe = join(dir, 'siso-disk');
  for (const tool of ['cat', 'tr']) symlinkSync(existsSync(`/bin/${tool}`) ? `/bin/${tool}` : `/usr/bin/${tool}`, join(dir, tool));
  writeFileSync(probe, `#!/bin/sh\necho probe >> "${calls}"\n[ "$4" = 1 ]\n`, { mode: 0o755 });
  for (const bad of [{ jobs: 0 }, { jobs: 2.5 }, { ramGiB: NaN }, { diskGiB: -1 }, { ramGiB: Infinity }, { jobs: 65537 }]) {
    const invalid = checkDispatchPreflight({ ...input, capacity: { ...capacity, ...bad } });
    assert.deepEqual(invalid.issues.map((issue) => issue.code), ['CAPACITY_INVALID']);
  }
  for (const binary of ['../siso-disk', '/bin/other', '', 'echo siso-disk']) {
    const invalid = checkDispatchPreflight({ ...input, capacity: { ...capacity, binary } });
    assert.deepEqual(invalid.issues.map((issue) => issue.code), ['CAPACITY_INVALID']);
  }
  assert.equal(existsSync(calls), false, 'a malformed request never runs the capacity tool');
  assert.equal(checkDispatchPreflight({ ...input, capacity: { ...capacity, jobs: 1 } }).ok, true);
  assert.equal(readFileSync(calls, 'utf8'), 'probe\n');
  const ssh = join(dir, 'ssh');
  const script = join(dir, 'script');
  const sshBody = `echo ssh >> "${calls}"\nprintf %s "$7" > "${script}"\n[ "$5" = -- ] && [ "$6" = builder ] || exit 97\nexec /bin/sh -c "$7"\n`;
  writeFileSync(ssh, `#!/bin/sh\n${sshBody}`, { mode: 0o755 });
  assert.equal(checkDispatchPreflight({ ...input, targetHost: 'builder' }).ok, true);
  assert.equal(readFileSync(calls, 'utf8'), 'probe\nssh\nprobe\n', 'an unbudgeted remote request checks the default budget in the same single trip');
  rmSync(calls);
  assert.match(readFileSync(script, 'utf8'), /OUT=\$\(/);
  assert.equal(checkDispatchPreflight({ ...input, allowOverFloor: true }).ok, true);
  assert.equal(existsSync(calls), false, 'a local dispatch never opens ssh');
  assert.equal(checkDispatchPreflight({ ...input, targetHost: 'builder', allowOverFloor: true }).ok, true);
  assert.doesNotMatch(readFileSync(script, 'utf8'), /OUT=\$\(/, 'an overridden dispatch sends no capacity probe');
  rmSync(calls);
  const defaults = join(dir, 'defaults');
  writeFileSync(probe, `#!/bin/sh\necho "$*" > "${defaults}"\nexit 0\n`, { mode: 0o755 });
  assert.equal(checkDispatchPreflight(input).ok, true);
  assert.equal(readFileSync(defaults, 'utf8'), `capacity --path=${target} --jobs 1 --disk-gib 5 --ram-gib 2 --json\n`);
  const named = '{"schema":"siso-disk.cli.v1","data":{"reasons":["disk-floor","ram-budget","bad reason;rm -rf"]}}';
  for (const [status, code] of [[3, 'CAPACITY_HOLD'], [2, 'CAPACITY_UNAVAILABLE'], [0, undefined]] as const) {
    const audit = `[ "$*" = "capacity --path=${target} --jobs 3 --disk-gib 1.5 --ram-gib 2 --json" ] || exit 99`;
    writeFileSync(probe, `#!/bin/sh\n${audit}\ncat <<'JSON'\n${named}\nJSON\nexit ${status}\n`, { mode: 0o755 });
    for (const host of ['local', 'builder']) {
      const report = run(host);
      assert.equal(report.ok, status === 0);
      assert.equal(report.issues[0]?.code, code);
      if (code !== undefined) assert.deepEqual(report.issues[0]?.reasons, ['disk-floor', 'ram-budget'], 'structured reasons, hostile text dropped');
      if (code === 'CAPACITY_HOLD') assert.match(report.issues[0]?.message ?? '', /\(disk-floor, ram-budget\)/);
    }
  }
  assert.equal(readFileSync(calls, 'utf8'), 'ssh\nssh\nssh\n');
  writeFileSync(join(dir, 'git'), '#!/bin/sh\necho abc1234deadbeef\n', { mode: 0o755 });
  const expectedHead = { repoPath: target, shaPrefix: 'abc1234' };
  const remote = { ...input, targetHost: 'builder', capacity, requiredBins: ['git', 'siso-disk'], expectedHead };
  assert.equal(checkDispatchPreflight(remote).ok, true);
  const missing = checkDispatchPreflight({ ...remote, requiredBins: ['git', 'missing'] });
  assert.deepEqual(missing.issues.map((i) => i.code), ['REQUIRED_BIN_MISSING']);
  const stale = checkDispatchPreflight({ ...remote, expectedHead: { ...expectedHead, shaPrefix: '1234567' } });
  assert.deepEqual(stale.issues.map((i) => i.code), ['TARGET_HEAD_SHA_MISMATCH']);
  for (const reply of ['P:0', 'P:0\nC:0\nC:2', 'P:0\nC:unknown']) {
    writeFileSync(ssh, `#!/bin/sh\necho '${reply}'\n`);
    assert.equal(run('builder').issues[0]?.code, 'CAPACITY_UNAVAILABLE');
  }
  process.env['PATH'] = target;
  assert.equal(run().issues[0]?.code, 'CAPACITY_UNAVAILABLE');
  assert.equal(checkDispatchPreflight({ ...input, capacity: { ...capacity, binary: probe } }).ok, true);
});
