import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  appendFleetMetric, checkLeafWorktree, globsOverlap, guardHeavySuiteRam, hookFilePath, readFleetMetrics, recommendedHostTier, runFleetTrain, spawnLeafWorktree,
} from './index.ts';
import { checkDispatchPreflight } from './dispatch-preflight.ts';
import { gitRun } from './worktree-spawn.ts';
import { fastInitGitRepo } from '../testloop/fast-git-template.api.ts';

function initTestRepo(dir: string): void {
  fastInitGitRepo(dir, { config: { 'user.name': 'siso-fleet', 'user.email': 'fleet@localhost.invalid' } });
  mkdirSync(join(dir, 'packages/a'), { recursive: true });
  mkdirSync(join(dir, 'packages/b'), { recursive: true });
  writeFileSync(join(dir, 'packages/a/mod.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'packages/b/mod.ts'), 'export const b = 1;\n');
  gitRun(['add', '-A'], dir);
  gitRun(['commit', '-m', 'init'], dir);
  // Detach main checkout so compare-and-swap on refs/heads/main is clean
  gitRun(['checkout', '--detach', 'HEAD'], dir);
}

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
