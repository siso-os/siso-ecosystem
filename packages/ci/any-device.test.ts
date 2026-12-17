// Tests for any-device distributed CI primitives promoted from HALO into Bedrock packages/ci.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bisectBatch, createSurgicalRevert } from './bisect.ts';
import { ciMain } from './cli.ts';
import { checkDevice, defaultDoctorSpec, doctorMain, probeDevice } from './doctor.ts';
import { runParallelGates, tokenizeCommand } from './fast-gate.ts';
import { evaluateLandReadiness, LOCAL_PROOF_SCHEMA, parseLocalProof } from './land.ts';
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

function makeTempRepo(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'base.txt'), 'v1\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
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

test('warm controller enforces trunk-only buildinfo writes (E1) and deterministic pool reuse policy', async (t) => {
  const repo = makeTempRepo(t, 'siso-ci-warm-');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const dir = warmDir(repo, join(repo, '.cache'));
  const trunkEnv = warmTypecheckEnv({ baseSha: sha, headSha: sha }, dir, 'HALO');
  const prEnv = warmTypecheckEnv({ baseSha: sha, headSha: 'b'.repeat(40) }, dir, 'HALO');
  assert.equal(trunkEnv['HALO_TSBUILDINFO_WRITE'], '1');
  assert.equal(prEnv['HALO_TSBUILDINFO_WRITE'], '0');
  assert.equal(trunkEnv['HALO_TSBUILDINFO_DIR'], prEnv['HALO_TSBUILDINFO_DIR']);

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

test('doctor fails closed on missing tools, Node mismatch, old git, or unpinned bedrock, and hashes deterministically', () => {
  const spec = defaultDoctorSpec({
    node: '22.23', gitMin: '2.38', tools: ['git', 'node', 'psql'],
    bedrock: { dir: '/b', ref: 'a'.repeat(40) }, paths: ['/ok'],
  });
  const okDeps = {
    nodeVersion: '22.23.5', platform: 'linux', arch: 'arm64',
    gitVersion: () => '2.45', onPath: () => true, gitHead: () => 'a'.repeat(40), exists: () => true,
  };
  const good = checkDevice(spec, probeDevice(spec, okDeps));
  assert.equal(good.ok, true);
  assert.equal(good.missing.length, 0);
  assert.match(good.hash, /^[0-9a-f]{64}$/);

  const badDeps = {
    nodeVersion: '20.11.0', platform: 'linux', arch: 'arm64',
    gitVersion: () => '2.30', onPath: (t: string) => t !== 'psql', gitHead: () => 'b'.repeat(40), exists: () => false,
  };
  const bad = checkDevice(spec, probeDevice(spec, badDeps));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing.map((m) => m.component).toSorted(), ['bedrock', 'git', 'node', 'path:/ok', 'tool:psql']);

  let stdout = '', stderr = '';
  const code = doctorMain(['--node', '22.23', '--tool', 'psql', '--json'], (s) => { stdout += s; }, (s) => { stderr += s; }, okDeps);
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).ok, true);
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
  const probe = ({ worktreeDir }: { worktreeDir: string }) => {
    try {
      return { ok: readFileSync(join(worktreeDir, 'f3.txt'), 'utf8').trim() !== 'BUG' };
    } catch {
      return { ok: true };
    }
  };
  const res = await bisectBatch(repo, goodSha, badSha, probe);
  assert.equal(res.status, 'isolated');
  assert.equal(res.culpritSha, culpritExpected);
  assert.ok(res.probeCount <= res.maxExpectedProbes);

  const flake = await bisectBatch(repo, goodSha, badSha, () => ({ ok: true }));
  assert.equal(flake.status, 'flake');

  const baseRed = await bisectBatch(repo, goodSha, badSha, () => ({ ok: false }));
  assert.equal(baseRed.status, 'baseline-red');

  const rev = await createSurgicalRevert(repo, badSha, culpritExpected, probe);
  assert.equal(rev.ok, true);
  assert.equal(rev.status, 'reverted-green');
});

test('evaluateLandReadiness closes both merge-guard holes: never overrides red remote check and rejects stale/unverified local proofs', async () => {
  const baseSha = '1'.repeat(40), headSha = '2'.repeat(40), treeSha = '3'.repeat(40), envHash = '4'.repeat(64);
  const pr = {
    number: 99, repo: 'org/repo', state: 'OPEN', headSha, baseRef: 'main', baseSha,
    remoteChecks: new Map<string, string>([['v3 gate', 'success']]),
  };
  const goodProof = parseLocalProof({
    schema: LOCAL_PROOF_SCHEMA, ok: true, baseSha, headSha, mergeTree: treeSha, doctorOk: true, envHash,
    checks: [{ name: 'halo-ci-v3', ok: true }],
  });
  assert.ok(goodProof !== null);

  // Local proof + remote green covers all required checks cleanly.
  const pass = evaluateLandReadiness({
    pr, requiredChecks: ['v3 gate', 'halo-ci-v3'], localProof: goodProof, expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.mode, 'local-proof');

  // Hole B closed: red remote check on exact head MUST refuse even with green local proof!
  const redRemote = evaluateLandReadiness({
    pr: { ...pr, remoteChecks: new Map([['v3 gate', 'success'], ['halo-ci-v3', 'failure']]) },
    requiredChecks: ['v3 gate', 'halo-ci-v3'], localProof: goodProof, expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });
  assert.equal(redRemote.ok, false);
  assert.match(redRemote.reasons[0] ?? '', /failure/);

  // Stale base SHA refused.
  const staleBase = evaluateLandReadiness({
    pr, requiredChecks: ['halo-ci-v3'], localProof: goodProof, expectedMergeTree: treeSha, expectedBaseSha: '9'.repeat(40),
  });
  assert.equal(staleBase.ok, false);
  assert.match(staleBase.reasons[0] ?? '', /stale base/);

  // Unverified device (doctorOk=false) refused.
  const badDoctor = evaluateLandReadiness({
    pr, requiredChecks: ['halo-ci-v3'], localProof: { ...goodProof, doctorOk: false }, expectedMergeTree: treeSha, expectedBaseSha: baseSha,
  });
  assert.equal(badDoctor.ok, false);

  // CLI dispatch for new verbs exposes help cleanly.
  for (const verb of ['doctor', 'parallel', 'barrels', 'migrations', 'land']) {
    let out = '', err = '';
    const code = await ciMain([verb, '--help'], { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
    assert.equal(code, 0, `${verb} --help failed: ${err}`);
    assert.match(out, /usage:/);
  }
});
