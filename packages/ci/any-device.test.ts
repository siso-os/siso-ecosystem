// Tests for any-device distributed CI primitives promoted from a client repo into Bedrock packages/ci.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { bisectBatch, createSurgicalRevert, withDetachedWorktree } from './bisect.ts';
import { CI_VERBS, ciMain } from './cli.ts';
import { checkDevice, defaultDoctorSpec, doctorMain, gitHeadOf, gitVersionCached, onPathIn, probeDevice } from './doctor.ts';
import { runParallelGates, tokenizeCommand } from './fast-gate.ts';
import { evaluateLandReadiness, landMain, LOCAL_PROOF_SCHEMA, parseLocalProof } from './land.ts';
import { materializeMergeTree, mergeTree } from './merge-tree.ts';
import { detectMigrationCollisions } from './migration-guard.ts';
import { closeOnce, decidePool, warmDir, warmTypecheckEnv } from './warm.ts';
import { scanWildcardBarrels, wildcardIncreases } from './wildcard-barrel.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.test' },
  }).trim();
}

// No git here, the test's or the tool's, starts a clean-up in the background; none reads this machine's own settings.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false',
});

/** A repo of one commit. Git makes it once; every case gets a copy. */
let made: string | null = null;
after(() => { if (made !== null) rmSync(made, { recursive: true, force: true }); });
function makeTempRepo(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (made !== null) { cpSync(made, dir, { recursive: true }); return dir; }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'base.txt'), 'v1\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  made = mkdtempSync(join(tmpdir(), 'siso-ci-made-'));
  cpSync(dir, made, { recursive: true });
  return dir;
}

test('mergeTree verifies clean speculative merges, catches conflicts and stale refs, and materializes byte-exact trees', (t) => {
  const repo = makeTempRepo(t, 'siso-ci-mt-');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(repo, 'feat.txt'), 'hello\n');
  git(repo, 'add', 'feat.txt');
  git(repo, 'commit', '-q', '-m', 'feat');
  const headSha = git(repo, 'rev-parse', 'HEAD');

  const mt = mergeTree({ repo, baseSha, headSha, baseRef: 'refs/heads/main', headRef: 'HEAD' });
  assert.equal(mt.clean, true);
  assert.deepEqual(mt.conflicts, []);
  assert.deepEqual(mt.files, ['feat.txt']);

  const matDir = mkdtempSync(join(tmpdir(), 'siso-ci-mat-'));
  t.after(() => rmSync(matDir, { recursive: true, force: true }));
  materializeMergeTree({ repo, baseSha, headSha }, mt.tree, matDir);
  assert.equal(readFileSync(join(matDir, 'feat.txt'), 'utf8'), 'hello\n');

  // Conflict control: both branches edit base.txt incompatibly.
  git(repo, 'checkout', '-q', 'main');
  writeFileSync(join(repo, 'base.txt'), 'main-edit\n');
  git(repo, 'commit', '-q', '-am', 'main-edit');
  const newMain = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'feat');
  writeFileSync(join(repo, 'base.txt'), 'feat-edit\n');
  git(repo, 'commit', '-q', '-am', 'feat-edit');
  const conflictHead = git(repo, 'rev-parse', 'HEAD');

  assert.throws(() => mergeTree({ repo, baseSha, headSha: conflictHead, baseRef: 'refs/heads/main', headRef: 'HEAD' }), /stale base SHA/);
  const bad = mergeTree({ repo, baseSha: newMain, headSha: conflictHead, baseRef: 'refs/heads/main', headRef: 'HEAD' });
  assert.equal(bad.clean, false);
  assert.deepEqual(bad.conflicts, ['base.txt']);
});

test('materializeMergeTree settles index past checkout second, cleans probe, and catches immediate same-size edits', (t) => {
  const repo = makeTempRepo(t, 'siso-ci-mt-settle-');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', 'feat');
  // Exceed Git checkout.thresholdForParallelism (100) so checkout.workers=0 exercises parallel checkout.
  const fileCount = 120;
  for (let i = 0; i < fileCount; i++) {
    writeFileSync(join(repo, `item-${String(i).padStart(3, '0')}.txt`), `val-${String(i).padStart(3, '0')}\n`);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'many-files');
  const headSha = git(repo, 'rev-parse', 'HEAD');
  const mt = mergeTree({ repo, baseSha, headSha, baseRef: 'refs/heads/main', headRef: 'HEAD' });
  assert.equal(mt.clean, true);

  const matDir = mkdtempSync(join(tmpdir(), 'siso-ci-mat-settle-'));
  t.after(() => rmSync(matDir, { recursive: true, force: true }));
  materializeMergeTree({ repo, baseSha, headSha }, mt.tree, matDir);

  assert.equal(git(matDir, 'write-tree'), mt.tree);
  assert.equal(existsSync(join(matDir, '.git', '.index-settle-probe')), false);
  const idxSec = statSync(join(matDir, '.git', 'index'), { bigint: true }).mtimeNs / 1_000_000_000n;
  for (let i = 0; i < fileCount; i++) {
    const fileSec = statSync(join(matDir, `item-${String(i).padStart(3, '0')}.txt`), { bigint: true }).mtimeNs / 1_000_000_000n;
    assert.ok(idxSec > fileSec, `expected index second (${idxSec}) > file second (${fileSec}) for item-${i}`);
  }
  assert.equal(git(matDir, 'diff-files', '--name-only'), '');

  // Immediate 0ms same-size edit MUST still be detected by git diff-files.
  const target = 'item-042.txt';
  const before = readFileSync(join(matDir, target), 'utf8');
  const after = `mod-${before.slice(4)}`;
  assert.equal(after.length, before.length);
  writeFileSync(join(matDir, target), after);
  assert.equal(git(matDir, 'diff-files', '--name-only'), target);
});

test('warm controller enforces trunk-only buildinfo writes (E1) and deterministic pool reuse policy', async (t) => {
  const repo = makeTempRepo(t, 'siso-ci-warm-');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const dir = warmDir(repo, join(repo, '.cache'));
  const trunkEnv = warmTypecheckEnv({ baseSha: sha, headSha: sha }, dir, 'CLIENT');
  const prEnv = warmTypecheckEnv({ baseSha: sha, headSha: 'b'.repeat(40) }, dir, 'CLIENT');
  assert.equal(trunkEnv['CLIENT_TSBUILDINFO_WRITE'], '1');
  assert.equal(prEnv['CLIENT_TSBUILDINFO_WRITE'], '0');
  assert.equal(trunkEnv['CLIENT_TSBUILDINFO_DIR'], prEnv['CLIENT_TSBUILDINFO_DIR']);

  assert.deepEqual(decidePool(null, 'k1', null), { start: 'cold' });
  assert.deepEqual(decidePool({ socket: '/s', snapshotKey: 'k1', pid: 1 }, 'k1', null), { reuse: { socket: '/s', snapshotKey: 'k1', pid: 1 } });
  assert.deepEqual(decidePool({ socket: '/s', snapshotKey: 'old', pid: 1 }, 'k1', 0), { start: 'stale' });
  assert.ok('private' in decidePool({ socket: '/s', snapshotKey: 'old', pid: 1 }, 'k1', 2));

  let closes = 0;
  const handle = closeOnce({ sock: '/s', close: async () => { closes += 1; return true; } });
  assert.ok(handle !== null);
  await Promise.all([handle.close(), handle.close()]);
  assert.equal(closes, 1);
});

test('doctor fails closed on missing tools, Node mismatch, old git, or unpinned bedrock, and hashes deterministically', (t) => {
  assert.deepEqual(defaultDoctorSpec().tools, ['git', 'node']);
  const spec = defaultDoctorSpec({
    node: '22.23', gitMin: '2.38', tools: ['git', 'node', 'psql'],
    bedrock: { dir: '/b', ref: 'a'.repeat(40) }, paths: ['/ok'],
  });
  const okDeps = {
    nodeVersion: 'v22.23.5', platform: 'linux', arch: 'arm64',
    gitVersion: () => '2.45', onPath: () => true, gitHead: () => 'a'.repeat(40), exists: () => true,
  };
  const good = checkDevice(spec, probeDevice(spec, okDeps));
  assert.equal(good.ok, true);
  assert.equal(good.facts.node, '22.23');
  assert.equal(good.missing.length, 0);
  assert.match(good.hash, /^[0-9a-f]{64}$/);

  const badDeps = {
    nodeVersion: '20.11.0', platform: 'linux', arch: 'arm64',
    gitVersion: () => '2.30', onPath: (tName: string) => tName !== 'psql', gitHead: () => 'b'.repeat(40), exists: () => false,
  };
  const bad = checkDevice(spec, probeDevice(spec, badDeps));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing.map((m) => m.component).toSorted(), ['bedrock', 'git', 'node', 'path:/ok', 'tool:psql']);

  let stdout = '', stderr = '';
  const code = doctorMain(['--node', '22.23', '--tool', 'psql', '--json'], (s) => { stdout += s; }, (s) => { stderr += s; }, okDeps);
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).ok, true);

  // Real filesystem probes: onPathIn, gitVersionCached, and gitHeadOf (branch, detached, worktree, packed-refs).
  const binDir = mkdtempSync(join(tmpdir(), 'siso-ci-doc-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const execTool = join(binDir, 'mytool');
  writeFileSync(execTool, '#!/bin/sh\nexit 0\n');
  chmodSync(execTool, 0o755);
  const noExec = join(binDir, 'noexec');
  writeFileSync(noExec, 'plain\n');
  chmodSync(noExec, 0o644);
  mkdirSync(join(binDir, 'adir'));
  const onPath = onPathIn(`${delimiter}${binDir}${delimiter}`);
  assert.equal(onPath('mytool'), true);
  assert.equal(onPath('noexec'), false);
  assert.equal(onPath('adir'), false);
  assert.equal(onPath('missing-tool'), false);

  const cacheFile = join(binDir, 'git-cache.json');
  const freshCache = join(binDir, 'git-cache-missing.json');
  assert.equal(gitVersionCached(null, cacheFile, () => '2.45'), null);
  assert.equal(gitVersionCached(join(binDir, 'nonexistent'), freshCache, () => '2.44'), '2.44');
  assert.equal(existsSync(freshCache), false);
  let spawns = 0;
  const spawnVer = (): string => { spawns += 1; return '2.45'; };
  const now = Date.now(), settledClock = (): number => Date.now() + 2_100;
  // An unsettled (just-modified within 2s) executable must neither persist nor hit cache.
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, () => now), '2.45');
  assert.equal(spawns, 1);
  assert.equal(existsSync(cacheFile), false);
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, () => now), '2.45');
  assert.equal(spawns, 2);
  // Once settled (>2s past ctime), gitVersionCached persists and reuses the entry.
  spawns = 0;
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, settledClock), '2.45');
  assert.equal(spawns, 1);
  assert.equal(existsSync(cacheFile), true);
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, settledClock), '2.45');
  assert.equal(spawns, 1);
  // A distinct executable path must NOT reuse execTool's cache entry.
  const execTool2 = join(binDir, 'mytool2');
  writeFileSync(execTool2, '#!/bin/sh\nexit 0\n');
  chmodSync(execTool2, 0o755);
  assert.equal(gitVersionCached(execTool2, cacheFile, spawnVer, settledClock), '2.45');
  assert.equal(spawns, 2);
  // Touching execTool back inside the racy window bypasses even a matching cached entry.
  writeFileSync(execTool, '#!/bin/sh\nexit 0\n');
  chmodSync(execTool, 0o755);
  const realExec = realpathSync(execTool), stExec = statSync(realExec, { bigint: true });
  const freshKey = `${realExec}\0${stExec.dev}\0${stExec.ino}\0${stExec.size}\0${stExec.mtimeNs}\0${stExec.ctimeNs}`;
  const racyClock = (): number => Number(stExec.ctimeNs / 1_000_000n) + 1_000;
  writeFileSync(cacheFile, JSON.stringify({ key: freshKey, version: '2.45' }));
  assert.equal(gitVersionCached(execTool, cacheFile, () => '2.46', racyClock), '2.46');
  // Corrupt / wrong-key entries are misses once settled.
  writeFileSync(cacheFile, '{broken');
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, settledClock), '2.45');
  assert.equal(spawns, 3);
  writeFileSync(cacheFile, JSON.stringify('not-an-object'));
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, settledClock), '2.45');
  assert.equal(spawns, 4);
  writeFileSync(cacheFile, JSON.stringify({ key: 'wrong-key', version: '2.45' }));
  assert.equal(gitVersionCached(execTool, cacheFile, spawnVer, settledClock), '2.45');
  assert.equal(spawns, 5);
  writeFileSync(cacheFile, JSON.stringify({ key: 'wrong-key', version: '2.45' }));
  assert.equal(gitVersionCached(execTool, cacheFile, () => null, settledClock), null);

  assert.equal(gitHeadOf(binDir), null);
  const repo = makeTempRepo(t, 'siso-ci-doc-repo-');
  const headSha = git(repo, 'rev-parse', 'HEAD');
  assert.equal(gitHeadOf(repo), headSha);
  const wtDir = join(binDir, 'wt');
  git(repo, 'worktree', 'add', '--detach', wtDir, headSha);
  assert.equal(gitHeadOf(wtDir), headSha);
  git(repo, 'worktree', 'remove', '--force', wtDir);
  git(repo, 'pack-refs', '--all');
  rmSync(join(repo, '.git', 'refs', 'heads', 'main'), { force: true });
  assert.equal(gitHeadOf(repo), headSha);
});

test('fast-gate rejects shell injection operators and runs independent tasks concurrently failing closed on red', async () => {
  assert.throws(() => tokenizeCommand('node -e 1 || true'), /shell operator/);
  assert.throws(() => tokenizeCommand('node -e 1; echo hi'), /shell operator/);
  assert.deepEqual(tokenizeCommand(`node --test "a/*.test.ts"`), ['node', '--test', 'a/*.test.ts']);

  const pass = await runParallelGates([
    { label: 'ok1', argv: [process.execPath, '-e', 'console.log(1)'] },
    { label: 'ok2', argv: [process.execPath, '-e', 'console.log(2)'] },
  ], { concurrency: 2 });
  assert.equal(pass.ok, true);

  const fail = await runParallelGates([
    { label: 'ok', argv: [process.execPath, '-e', 'process.exit(0)'] },
    { label: 'red', argv: [process.execPath, '-e', 'process.exit(1)'] },
  ]);
  assert.equal(fail.ok, false);
});

test('wildcard-barrel detects anonymous export * while allowing named re-exports', () => {
  const files: Record<string, string> = {
    'src/good.ts': `export { alpha, beta } from './a.ts';\nexport type { Foo } from './b.ts';\n`,
    'src/bad.ts': `export * from './secret.ts';\nexport * as ns from './ns.ts';\n`,
  };
  const counts = scanWildcardBarrels(Object.keys(files), (f) => files[f] ?? '');
  assert.deepEqual(counts, { '["src/bad.ts","./secret.ts",false]': 1 });
  assert.equal(wildcardIncreases(counts, {}).length, 1);
  assert.deepEqual(wildcardIncreases(counts, counts), []);
});

test('migration-guard catches pr-vs-trunk, pr-vs-pr, and pr-internal collisions with exact nextFree', () => {
  const trunk = ['db/migrations/core/0001_init.sql', 'db/migrations/core/0002_users.sql'];
  const collisions = detectMigrationCollisions(trunk, [
    { pr: 10, files: ['db/migrations/core/0002_dup_trunk.sql', 'db/migrations/core/0003_a.sql', 'db/migrations/core/0003_b.sql'] },
    { pr: 11, files: ['db/migrations/core/0003_conflict_pr.sql'] },
  ]);
  assert.deepEqual(collisions.map((c) => c.kind), ['pr-vs-trunk', 'pr-internal', 'pr-vs-pr']);
  assert.equal(collisions[2]?.nextFree, 4);
});

test('bisectBatch isolates exact culprit in O(log N), detects flakes/baseline-red, and createSurgicalRevert verifies green', async (t) => {
  const repo = makeTempRepo(t, 'siso-ci-bisect-');
  const parentDir = mkdtempSync(join(tmpdir(), 'siso-ci-bisect-parent-'));
  t.after(() => rmSync(parentDir, { recursive: true, force: true }));

  // Verify linkWorktreeDeps (matching node_modules + .bedrock + .siso/kit-root.local + --kit-path probe) and cleanup.
  const fakeKit = mkdtempSync(join(tmpdir(), 'siso-ci-kit-'));
  t.after(() => rmSync(fakeKit, { recursive: true, force: true }));
  writeFileSync(join(fakeKit, 'kit-marker.txt'), 'ok\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"t"}\n');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  mkdirSync(join(repo, '.agents'), { recursive: true });
  mkdirSync(join(repo, '.siso'), { recursive: true });
  writeFileSync(join(repo, '.siso', 'keep'), 'ok\n');
  writeFileSync(join(repo, '.agents', 'siso-kit.ts'), `console.log(${JSON.stringify(fakeKit)});\n`);
  git(repo, 'add', 'package.json', 'package-lock.json', '.agents/siso-kit.ts', '.siso/keep');
  git(repo, 'commit', '-q', '-m', 'deps-setup');
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'dep.txt'), 'dep\n');

  const prevEnvBedrock = process.env['SISO_BEDROCK'];
  delete process.env['SISO_BEDROCK'];
  t.after(() => {
    if (prevEnvBedrock === undefined) delete process.env['SISO_BEDROCK'];
    else process.env['SISO_BEDROCK'] = prevEnvBedrock;
  });

  // 1) Probe via .agents/siso-kit.ts --kit-path (with nonexistent .siso/kit-root.local ignored) + node_modules symlink.
  writeFileSync(join(repo, '.siso', 'kit-root.local'), `${join(parentDir, 'missing-kit-pin')}\n`);
  let capturedWt = '';
  await withDetachedWorktree(repo, 'HEAD', (wt) => {
    capturedWt = wt;
    assert.equal(dirname(wt), parentDir);
    assert.ok(basename(wt).startsWith('siso-ci-bisect-'));
    assert.equal(lstatSync(join(wt, 'node_modules')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(wt, 'node_modules', 'dep.txt'), 'utf8'), 'dep\n');
    assert.equal(lstatSync(join(wt, '.bedrock')).isSymbolicLink(), true);
    assert.equal(realpathSync(join(wt, '.bedrock')), realpathSync(fakeKit));
    assert.equal(readFileSync(join(wt, '.siso', 'kit-root.local'), 'utf8'), `${realpathSync(fakeKit)}\n`);
  }, parentDir);
  assert.equal(existsSync(capturedWt), false);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').includes(capturedWt), false);
  rmSync(join(repo, '.siso', 'kit-root.local'), { force: true });

  // 1b) Probe script returning a nonexistent path falls through cleanly without throwing.
  const badProbeRepo = makeTempRepo(t, 'siso-ci-badprobe-');
  mkdirSync(join(badProbeRepo, '.agents'), { recursive: true });
  writeFileSync(join(badProbeRepo, '.agents', 'siso-kit.ts'), `console.log(${JSON.stringify(join(parentDir, 'missing-probe'))});\n`);
  git(badProbeRepo, 'add', '.agents/siso-kit.ts');
  git(badProbeRepo, 'commit', '-q', '-m', 'bad-probe');
  await withDetachedWorktree(badProbeRepo, 'HEAD', (wt) => {
    assert.equal(existsSync(join(wt, '.bedrock')), false);
  }, parentDir);

  // 2) Resolve via .siso/kit-root.local (taking precedence over --kit-path) and skip node_modules when package-lock differs.
  const fakeKit2 = mkdtempSync(join(tmpdir(), 'siso-ci-kit2-'));
  t.after(() => rmSync(fakeKit2, { recursive: true, force: true }));
  writeFileSync(join(repo, '.siso', 'kit-root.local'), `${fakeKit2}\n`);
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
  await withDetachedWorktree(repo, 'HEAD', (wt) => {
    assert.equal(existsSync(join(wt, 'node_modules')), false);
    assert.equal(realpathSync(join(wt, '.bedrock')), realpathSync(fakeKit2));
  }, parentDir);
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  rmSync(join(repo, '.siso', 'kit-root.local'), { force: true });

  // 3) Resolve via repoDir/.bedrock.
  mkdirSync(join(repo, '.bedrock'), { recursive: true });
  await withDetachedWorktree(repo, 'HEAD', (wt) => {
    assert.equal(realpathSync(join(wt, '.bedrock')), realpathSync(join(repo, '.bedrock')));
  }, parentDir);
  rmSync(join(repo, '.bedrock'), { recursive: true, force: true });

  // 4) Failed worktree add still removes temp dir cleanly.
  const beforeEntries = git(repo, 'worktree', 'list', '--porcelain');
  await assert.rejects(() => withDetachedWorktree(repo, 'deadbeef'.repeat(5), () => undefined, parentDir));
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), beforeEntries);

  const goodSha = git(repo, 'rev-parse', 'HEAD');
  const commits: string[] = [];
  for (let i = 1; i <= 4; i++) {
    writeFileSync(join(repo, `f${i}.txt`), i === 3 ? 'BUG\n' : `ok-${i}\n`);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', `c${i}`);
    commits.push(git(repo, 'rev-parse', 'HEAD'));
  }
  const badSha = commits[3] ?? '';
  const culpritExpected = commits[2] ?? '';
  assert.ok(badSha !== '' && culpritExpected !== '');
  const seenWts: string[] = [];
  const probe = ({ worktreeDir }: { worktreeDir: string }) => {
    seenWts.push(worktreeDir);
    try {
      return { ok: readFileSync(join(worktreeDir, 'f3.txt'), 'utf8').trim() !== 'BUG' };
    } catch {
      return { ok: true };
    }
  };
  const tBisect = performance.now();
  const res = await bisectBatch(repo, goodSha, badSha, probe, parentDir);
  const bisectElapsed = Math.ceil(performance.now() - tBisect) + 50;
  assert.equal(res.status, 'isolated');
  assert.equal(res.culpritSha, culpritExpected);
  assert.equal(res.culpritIndex, 3);
  assert.equal(res.probeCount, res.probes.length);
  assert.ok(res.probes.length >= 3);
  assert.ok(res.probeCount <= res.maxExpectedProbes);
  assert.equal(res.probes[0]?.probeIndex, 1);
  assert.equal(res.probes[0]?.phase, 'confirm-bad');
  assert.equal(res.probes[0]?.detail, 'fail');
  assert.ok((res.probes[0]?.durationMs ?? -1) >= 0 && (res.probes[0]?.durationMs ?? 9e9) <= bisectElapsed);
  assert.equal(res.probes[1]?.probeIndex, 2);
  assert.equal(res.probes[1]?.phase, 'confirm-good');
  assert.equal(res.probes[1]?.detail, 'pass');
  assert.equal(res.probes[2]?.phase, 'bisect');
  assert.ok(seenWts.every((w) => dirname(w) === parentDir && !existsSync(w)));

  // The searches below differ only in what the probe says, so their trees are folders of this test: the search above took real worktrees.
  const asked: string[] = [], told = mkdtempSync(join(tmpdir(), 'siso-ci-told-'));
  t.after(() => rmSync(told, { recursive: true, force: true }));
  const folders: typeof withDetachedWorktree<{ readonly ok: boolean }> = async (_repo, ref, probeIn) => {
    asked.push(ref);
    const at = join(told, ref);
    mkdirSync(at, { recursive: true });
    for (let i = 1; i <= commits.indexOf(ref) + 1; i++) writeFileSync(join(at, `f${i}.txt`), '');
    return probeIn(at);
  };

  // Culprit at final commit kills off-by-one upper bound (batchCommits.length - 1 vs + 1).
  const lastProbe = ({ worktreeDir }: { worktreeDir: string }) => ({ ok: !existsSync(join(worktreeDir, 'f4.txt')) });
  const lastRes = await bisectBatch(repo, goodSha, badSha, lastProbe, parentDir, folders);
  assert.equal(lastRes.status, 'isolated');
  assert.equal(lastRes.culpritSha, badSha);
  assert.equal(lastRes.culpritIndex, 4);

  const flake = await bisectBatch(repo, goodSha, badSha, () => ({ ok: true }), parentDir, folders);
  assert.equal(flake.status, 'flake');
  assert.equal(flake.probeCount, 1);

  const baseRed = await bisectBatch(repo, goodSha, badSha, () => ({ ok: false }), parentDir, folders);
  assert.deepEqual(asked, [badSha, goodSha, commits[1], commits[2], badSha, badSha, goodSha], 'the bad end first, then the good one, then halves');
  assert.equal(baseRed.status, 'baseline-red');
  assert.equal(baseRed.culpritSha, null);
  assert.equal(baseRed.culpritIndex, null);
  assert.equal(baseRed.probeCount, 2);
  assert.equal(baseRed.probes.length, 2);

  let revWt = '';
  const tRev = performance.now();
  const rev = await createSurgicalRevert(repo, badSha, culpritExpected, (input) => {
    revWt = input.worktreeDir;
    return probe(input);
  }, { worktreeParentDir: parentDir });
  const revElapsed = Math.ceil(performance.now() - tRev) + 50;
  assert.equal(rev.ok, true);
  assert.equal(rev.status, 'reverted-green');
  assert.equal(rev.detail, 'surgical revert verified green');
  assert.ok(rev.durationMs >= 0 && rev.durationMs <= revElapsed);
  assert.equal(dirname(revWt), parentDir);
  assert.ok(basename(revWt).startsWith('siso-ci-revert-'));
  assert.equal(existsSync(revWt), false);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').includes(revWt), false);

  // Revert still red path.
  const stillRed = await createSurgicalRevert(repo, badSha, culpritExpected, () => ({ ok: false }), {
    revertBranch: 'ci/revert-still-red-test', worktreeParentDir: parentDir,
  });
  assert.equal(stillRed.ok, false);
  assert.equal(stillRed.status, 'revert-still-red');
  assert.equal(stillRed.detail, 'reverted tree still fails checks');
  assert.ok(stillRed.durationMs >= 0 && stillRed.durationMs < 30_000);

  // Caller branch refusal guard.
  const origBranch = git(repo, 'symbolic-ref', '--short', 'HEAD');
  await assert.rejects(
    () => createSurgicalRevert(repo, badSha, culpritExpected, probe, { revertBranch: origBranch }),
    /refuses to mutate caller branch/,
  );

  // Revert conflict path cleans up worktree AND deletes revert branch.
  writeFileSync(join(repo, 'f3.txt'), 'CONFLICT-LINE\n');
  git(repo, 'add', 'f3.txt');
  git(repo, 'commit', '-q', '-m', 'c5-conflict');
  const conflictBad = git(repo, 'rev-parse', 'HEAD');
  const conflict = await createSurgicalRevert(repo, conflictBad, culpritExpected, probe, {
    revertBranch: 'ci/revert-conflict-test', worktreeParentDir: parentDir,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'revert-conflict');
  assert.equal(conflict.revertSha, null);
  assert.equal(conflict.revertBranch, null);
  assert.ok(conflict.detail.length > 0 && conflict.detail !== 'git revert conflict');
  assert.equal(git(repo, 'branch', '--list', 'ci/revert-conflict-test'), '');

  // Merge-commit revert succeeds with -m 1.
  git(repo, 'checkout', '-q', '-b', 'side-merge', goodSha);
  writeFileSync(join(repo, 'side.txt'), 'side-bad\n');
  git(repo, 'add', 'side.txt');
  git(repo, 'commit', '-q', '-m', 'side');
  git(repo, 'checkout', '-q', origBranch);
  git(repo, 'merge', '--no-ff', '-q', '-m', 'merge-side', 'side-merge');
  const mergeSha = git(repo, 'rev-parse', 'HEAD');
  const mergeRev = await createSurgicalRevert(repo, mergeSha, mergeSha, ({ worktreeDir }) => ({
    ok: !existsSync(join(worktreeDir, 'side.txt')),
  }), { revertBranch: 'ci/revert-merge-test', worktreeParentDir: parentDir });
  assert.equal(mergeRev.ok, true);
  assert.equal(mergeRev.status, 'reverted-green');
});

test('evaluateLandReadiness closes both merge-guard holes: never overrides red remote check and rejects stale/unverified local proofs', async () => {
  const baseSha = '1'.repeat(40), headSha = '2'.repeat(40), treeSha = '3'.repeat(40), envHash = '4'.repeat(64);
  const pr = {
    number: 99, repo: 'org/repo', state: 'OPEN', headSha, baseRef: 'main', baseSha, stackBase: null,
    remoteChecks: new Map<string, string>([['v3 gate', 'success']]),
  };
  const goodProof = parseLocalProof({
    schema: LOCAL_PROOF_SCHEMA, ok: true, baseSha, headSha, mergeTree: treeSha, doctorOk: true, envHash,
    checks: [{ name: 'client-ci-v3', ok: true }],
  });
  assert.ok(goodProof !== null);

  // Local proof + remote green covers all required checks cleanly.
  const pass = evaluateLandReadiness({
    pr, requiredChecks: ['v3 gate', 'client-ci-v3'], localProof: goodProof, expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.mode, 'local-proof');

  // Hole B closed: red remote check on exact head MUST refuse even with green local proof!
  const redRemote = evaluateLandReadiness({
    pr: { ...pr, remoteChecks: new Map([['v3 gate', 'success'], ['client-ci-v3', 'failure']]) },
    requiredChecks: ['v3 gate', 'client-ci-v3'], localProof: goodProof, expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });
  assert.equal(redRemote.ok, false);
  assert.match(redRemote.reasons[0] ?? '', /failure/);

  // Stale base SHA refused.
  const staleBase = evaluateLandReadiness({
    pr, requiredChecks: ['client-ci-v3'], localProof: goodProof, expectedMergeTree: treeSha, expectedBaseSha: '9'.repeat(40),
  });
  assert.equal(staleBase.ok, false);
  assert.match(staleBase.reasons[0] ?? '', /stale base/);

  // Unverified device (doctorOk=false) refused.
  const badDoctor = evaluateLandReadiness({
    pr, requiredChecks: ['client-ci-v3'], localProof: { ...goodProof, doctorOk: false }, expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });
  assert.equal(badDoctor.ok, false);

  // CLI dispatch for new verbs exposes help cleanly and CI_VERBS lists all new verbs.
  assert.ok(CI_VERBS.includes('doctor'));
  for (const verb of ['doctor', 'parallel', 'barrels', 'migrations', 'land']) {
    let out = '', err = '';
    const code = await ciMain([verb, '--help'], { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
    assert.equal(code, 0, `${verb} --help failed: ${err}`);
    assert.match(out, /usage:/);
  }
});

test('a required check lands only when it ran and succeeded: skipped, neutral, stale and missing are refused', () => {
  const baseSha = '1'.repeat(40), headSha = '2'.repeat(40), treeSha = '3'.repeat(40);
  const land = (checks: readonly (readonly [string, string])[], requiredChecks: readonly string[], localOk: string | null = null) => evaluateLandReadiness({
    pr: { number: 99, repo: 'org/repo', state: 'OPEN', headSha, baseRef: 'main', baseSha, stackBase: null, remoteChecks: new Map(checks) },
    requiredChecks,
    localProof: localOk === null ? null : {
      schema: LOCAL_PROOF_SCHEMA, ok: true, baseSha, headSha, mergeTree: treeSha, doctorOk: true, envHash: '4'.repeat(64),
      checks: [{ name: localOk, ok: true }],
    },
    expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });

  for (const state of ['skipped', 'neutral', 'stale', 'SKIPPED']) {
    const remote = land([['v3 gate', state], ['lint', 'success']], ['v3 gate']);
    assert.equal(remote.ok, false, `remote: a required check that is ${state} must not land`);
    assert.match(remote.reasons.join('\n'), /"v3 gate"/);
    const local = land([['v3 gate', state]], ['v3 gate', 'client-ci-v3'], 'client-ci-v3');
    assert.equal(local.ok, false, `local proof: an uncovered required check that is ${state} must not land`);
    assert.match(local.reasons.join('\n'), /v3 gate/);
  }
  assert.equal(land([['lint', 'success']], ['v3 gate']).ok, false);

  // The local proof itself ran the check, so a skipped remote copy of it changes nothing.
  assert.equal(land([['v3 gate', 'skipped']], ['v3 gate'], 'v3 gate').ok, true);
  // A job nobody requires may be skipped by design (a PR never runs the release jobs).
  assert.equal(land([['fast', 'success'], ['certify', 'skipped']], ['fast']).ok, true);

  // With no --require list nobody has said which checks matter, so a skipped one cannot be waved through.
  const unnamed = land([['fast', 'success'], ['certify', 'skipped']], []);
  assert.equal(unnamed.ok, false);
  assert.match(unnamed.reasons.join('\n'), /--require/);
  assert.equal(land([['fast', 'success']], []).ok, true);
});

test('landMain --local-proof fetches refs/pull/<N>/head into origin/pr/<N> and verifies speculative mergeTree', (t) => {
  const bare = mkdtempSync(join(tmpdir(), 'siso-ci-land-bare-'));
  const work = makeTempRepo(t, 'siso-ci-land-work-');
  const binDir = mkdtempSync(join(tmpdir(), 'siso-ci-land-bin-'));
  t.after(() => { rmSync(bare, { recursive: true, force: true }); rmSync(binDir, { recursive: true, force: true }); });
  git(bare, 'init', '-q', '--bare');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', '-q', 'origin', 'main');
  const baseSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', '-b', 'pr-feat');
  writeFileSync(join(work, 'pr.txt'), 'from-pr\n');
  git(work, 'add', 'pr.txt');
  git(work, 'commit', '-q', '-m', 'pr-commit');
  const headSha = git(work, 'rev-parse', 'HEAD');
  const mt = mergeTree({ repo: work, baseSha, headSha, baseRef: 'refs/heads/main', headRef: 'refs/heads/pr-feat' });
  assert.equal(mt.clean, true);
  git(work, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  git(work, 'checkout', '-q', 'main');
  git(work, 'branch', '-D', 'pr-feat');
  const proofPath = join(binDir, 'proof.json');
  writeFileSync(proofPath, JSON.stringify({
    schema: LOCAL_PROOF_SCHEMA, ok: true, baseSha, headSha, mergeTree: mt.tree, doctorOk: true, envHash: '4'.repeat(64),
    checks: [{ name: 'client-ci-v3', ok: true }],
  }));
  const prJson = JSON.stringify({ state: 'open', head: { sha: headSha }, base: { ref: 'main', sha: baseSha }, stack: null });
  const ghPath = join(binDir, 'gh');
  writeFileSync(ghPath, [
    '#!/bin/sh',
    'case "$1 $2" in',
    `  "api repos/org/repo/pulls/7") printf '%s' '${prJson}' ;;`,
    '  "api repos/org/repo/commits/' + headSha + '/check-runs"*) printf \'{"check_runs":[]}\' ;;',
    '  "api repos/org/repo/commits/' + headSha + '/status"*) printf \'{"statuses":[]}\' ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  chmodSync(ghPath, 0o755);
  const prevPath = process.env['PATH'] ?? '';
  process.env['PATH'] = `${binDir}${delimiter}${prevPath}`;
  t.after(() => { process.env['PATH'] = prevPath; });

  let out = '', err = '';
  const code = landMain(
    ['--pr', '7', '--repo', 'org/repo', '--require', 'client-ci-v3', '--local-proof', proofPath, '--dry-run', '--cwd', work],
    work, (s) => { out += s; }, (s) => { err += s; },
  );
  assert.equal(code, 0, err);
  assert.equal(JSON.parse(out).mode, 'local-proof');
  assert.equal(git(work, 'rev-parse', 'refs/remotes/origin/pr/7'), headSha);
});

test('landMain lands a stacked PR through the background merge, only from the bottom of its stack', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ci-land-stack-'));
  const prevPath = process.env['PATH'] ?? '';
  t.after(() => { process.env['PATH'] = prevPath; rmSync(dir, { recursive: true, force: true }); });
  const headSha = '2'.repeat(40), calls = join(dir, 'calls');
  // A stand-in `gh` that answers from files and records what it was asked to change.
  writeFileSync(join(dir, 'gh'), [
    '#!/bin/sh',
    // Only what the shell does itself: this runs some eighty times.
    `[ . -ef '${dir}' ] || { echo "ran in $PWD" >&2; exit 1; }`,
    'show() { while IFS= read -r line || [ -n "$line" ]; do printf \'%s\\n\' "$line"; done < "$1"; }',
    'case "$*" in',
    '  "api repos/org/repo/pulls/7") show pr.json ;;',
    '  *check-runs*) printf \'{"check_runs":[{"name":"gate","status":"completed","conclusion":"success"}]}\' ;;',
    '  */status*) printf \'{"statuses":[]}\' ;;',
    '  "pr merge "*) echo "$*" >> calls ;;',
    '  "api -X PUT repos/org/repo/pulls/7/merge-async "*) echo "$*" >> calls; printf \'{"status":"pending","details":{"uuid":"u-1"}}\' ;;',
    '  "api repos/org/repo/pulls/7/merge-async/u-1") echo poll >> calls',
    '    n=0; while read -r line; do case "$line" in *poll*) n=$((n + 1)) ;; esac; done < calls',
    '    if [ "$n" -ge 2 ]; then show result.json; else printf \'{"status":"pending","details":{"uuid":"u-1"}}\'; fi ;;',
    '  *) echo "unexpected: $*" >&2; exit 1 ;;',
    'esac',
  ].join('\n'));
  chmodSync(join(dir, 'gh'), 0o755);
  process.env['PATH'] = `${dir}${delimiter}${prevPath}`;
  const land = (baseRef: string, stack: unknown, result: unknown): { code: number; out: string; err: string; calls: string[] } => {
    writeFileSync(calls, '');
    writeFileSync(join(dir, 'pr.json'), JSON.stringify({ state: 'open', head: { sha: headSha }, base: { ref: baseRef, sha: '1'.repeat(40) }, stack }));
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
    let out = '', err = '';
    const code = landMain(['--pr', '7', '--repo', 'org/repo', '--require', 'gate'], dir, (s) => { out += s; }, (s) => { err += s; });
    return { code, out, err, calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
  };
  const merged = { status: 'merged', details: { message: 'ok', sha: '3'.repeat(40) } }, stack = { base: { ref: 'main' }, position: 1, size: 2 };

  const plain = land('main', null, merged);
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual(plain.calls, [`pr merge 7 -R org/repo --squash --match-head-commit ${headSha}`]);

  const bottom = land('main', stack, merged);
  assert.equal(bottom.code, 0, bottom.err);
  assert.equal(JSON.parse(bottom.out).merged, true);
  assert.deepEqual(bottom.calls, [
    `api -X PUT repos/org/repo/pulls/7/merge-async -f sha=${headSha} -f merge_method=squash -f merge_action=direct_merge`, 'poll', 'poll',
  ]);

  const upper = land('feat/below', stack, merged);
  assert.equal(upper.code, 1);
  assert.match(upper.err, /would merge every open PR below it/);
  assert.deepEqual(upper.calls, [], 'nothing was asked of GitHub');

  const refused = land('main', stack, { status: 'failed', details: { message: 'a required check is red' } });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /did not merge PR #7 \(failed\): a required check is red/);
  assert.equal(refused.out, '', 'never reports a merge that did not happen');

  const odds = [[{ details: {} }, /\(unreadable\): no reason given/], [['?'], /\(unreadable\)/], [{ status: 'pending' }, /\(pending\)/]] as const;
  for (const [answer, why] of odds) {
    const odd = land('main', stack, answer);
    assert.deepEqual([odd.code, odd.out], [1, ''], 'an answer it cannot read is not a merge');
    assert.match(odd.err, why);
  }
  assert.match(land('main', { size: 2 }, merged).err, /stacked on main/, 'a stack whose base is not given is refused');

  // GitHub never finishes: after about two minutes it says so, having asked for the merge once.
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
  const stuck = land('main', stack, { status: 'pending', details: { uuid: 'u-1' } });
  assert.equal(stuck.code, 1);
  assert.match(stuck.err, /still merging PR #7: look at the PR before landing it again/);
  assert.equal(stuck.calls.filter((c) => c !== 'poll').length, 1);
  const waited = wait.mock.calls.map((c) => Number(c.arguments[3]));
  assert.deepEqual(waited.slice(0, 6), [250, 500, 1000, 2000, 4000, 5000]);
  assert.ok(waited.reduce((a, b) => a + b, 0) >= 120_000, 'gives GitHub two minutes');
});
