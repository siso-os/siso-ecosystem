// Adversarial filesystem tests: a real temp root with real symlinks, git repos, lock files and hard links. Every invariant
// must refuse its planted unsafe delete, and the clean candidate beside it must still be allowed and deleted exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DiskInvariantError,
  INVARIANTS,
  executeCleanup,
  parseCleanupPolicy,
  planCleanup,
  type CandidateVerdict,
  type CleanupPolicy,
  type DryRunReceipt,
  type GitRunner,
} from './disk-invariants.ts';

// Isolate git from the machine's own config: no global hooks, signing or identity leak into the fixtures or the probe.
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_CONFIG_NOSYSTEM'] = '1';

const DAY_MS = 86_400_000;
const NOW = Date.now();
const OLD = (NOW - 10 * DAY_MS) / 1000;

interface Fixture {
  readonly base: string;
  readonly root: string;
  readonly outside: string;
  readonly policy: CleanupPolicy;
}

function fixture(over: Partial<CleanupPolicy> = {}): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'disk-inv-')));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'precious.txt'), 'must survive every cleanup');
  const policy: CleanupPolicy = { root, protectedPaths: [], leasedPaths: [], tenantRoots: [], minAgeMs: 2 * DAY_MS, maxEntries: 10_000, ...over };
  return { base, root, outside, policy };
}

function put(root: string, rel: string, bytes = 16): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x'.repeat(bytes));
  return path;
}

/** Make every entry look ten days old, links included, so only the planted fault can refuse. */
function age(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    lutimesSync(path, OLD, OLD);
    return;
  }
  if (st.isDirectory()) for (const name of readdirSync(path)) age(join(path, name));
  utimesSync(path, OLD, OLD);
}

function git(repo: string, ...args: string[]): void {
  // No detached auto-maintenance: it wrote .git/objects/maintenance.lock while age() walked the tree (ENOENT on CI).
  const quiet = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
  execFileSync('git', ['-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=', '-c', 'commit.gpgsign=false', ...quiet, ...args], { stdio: 'ignore' });
}

function repoWithCommit(root: string, rel: string): string {
  const repo = join(root, rel);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, 'src/app.ts', 32);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'fixture');
  return repo;
}

function only(receipt: DryRunReceipt, target: string): CandidateVerdict {
  const found = receipt.candidates.find((c) => c.target === target);
  assert.ok(found !== undefined, `no verdict for ${target}`);
  return found;
}

function codes(v: CandidateVerdict): string[] {
  return v.refusals.map((r) => `${r.invariant}:${r.code}`);
}

function refusedWith(receipt: DryRunReceipt, target: string, invariant: string, code: string): void {
  const v = only(receipt, target);
  assert.equal(v.allowed, false, `${target} must be refused`);
  assert.ok(codes(v).includes(`${invariant}:${code}`), `${target}: expected ${invariant}:${code}, got ${codes(v).join(',')}`);
}

function allocatedOf(path: string): number {
  const st = lstatSync(path);
  let total = st.blocks * 512;
  if (st.isDirectory()) for (const name of readdirSync(path)) total += allocatedOf(join(path, name));
  return total;
}

function cleanup(f: Fixture): void {
  rmSync(f.base, { recursive: true, force: true });
}

test('nine invariants are documented', () => {
  assert.deepEqual(Object.keys(INVARIANTS), ['INV-01', 'INV-02', 'INV-03', 'INV-04', 'INV-05', 'INV-06', 'INV-07', 'INV-08', 'INV-09']);
});

test('GREEN: an old, clean cache is allowed, priced exactly by the dry run, and deleted exactly by execution', () => {
  const f = fixture();
  put(f.root, 'cache/a.bin', 4096);
  put(f.root, 'cache/deep/b.bin', 10_000);
  put(f.root, 'cache/yarn.lock', 7);
  put(f.root, 'cache/.env.example', 5);
  put(f.root, 'keep/notes.md', 9);
  age(f.root);
  const expectedAllocated = allocatedOf(join(f.root, 'cache'));
  const receipt = planCleanup(f.policy, ['cache'], { now: NOW });
  const v = only(receipt, 'cache');
  assert.deepEqual(codes(v), []);
  assert.equal(v.apparentBytes, 4096 + 10_000 + 7 + 5);
  assert.equal(v.allocatedBytes, expectedAllocated);
  assert.equal(receipt.reclaimableAllocatedBytes, expectedAllocated);
  assert.equal(receipt.mode, 'dry-run');
  assert.ok(existsSync(join(f.root, 'cache/a.bin')), 'a dry run touches nothing');
  const done = executeCleanup(receipt, f.policy, { now: NOW });
  assert.deepEqual(done.deleted, ['cache']);
  assert.equal(done.freedAllocatedBytes, expectedAllocated);
  assert.equal(existsSync(join(f.root, 'cache')), false);
  assert.ok(existsSync(join(f.root, 'keep/notes.md')));
  assert.equal(JSON.stringify(receipt).includes(f.base), false, 'receipts carry relative paths only');
  cleanup(f);
});

test('INV-09: a symlinked target, a symlinked parent and a ../ or absolute escape are refused; nothing outside is touched', () => {
  const f = fixture();
  symlinkSync(f.outside, join(f.root, 'link-out'));
  symlinkSync(f.outside, join(f.root, 'parent-link'));
  mkdirSync(join(f.root, 'real'));
  symlinkSync(join(f.root, 'real'), join(f.root, 'link-in'));
  age(f.root);
  const receipt = planCleanup(f.policy, ['link-out', 'parent-link/precious.txt', 'link-in', '../outside'], { now: NOW });
  refusedWith(receipt, 'link-out', 'INV-09', 'SYMLINK_ESCAPE');
  refusedWith(receipt, 'parent-link/precious.txt', 'INV-09', 'SYMLINK_ESCAPE');
  refusedWith(receipt, 'link-in', 'INV-09', 'SYMLINK_IN_PATH');
  refusedWith(receipt, '../outside', 'INV-09', 'PATH_ESCAPE');
  assert.equal(receipt.allowedCount, 0);
  const done = executeCleanup(receipt, f.policy, { now: NOW });
  assert.deepEqual(done.deleted, []);
  assert.ok(existsSync(join(f.outside, 'precious.txt')));
  refusedWith(planCleanup(f.policy, [f.outside], { now: NOW }), '../outside', 'INV-09', 'PATH_ESCAPE');
  cleanup(f);
});

test('INV-09: a link inside an allowed candidate is a leaf: its target is never walked, counted or deleted', () => {
  const f = fixture();
  put(f.outside, 'huge.bin', 50_000);
  put(f.root, 'scratch/a.txt', 10);
  symlinkSync(f.outside, join(f.root, 'scratch/escape'));
  age(f.root);
  const receipt = planCleanup(f.policy, ['scratch'], { now: NOW });
  const v = only(receipt, 'scratch');
  assert.equal(v.allowed, true, codes(v).join(','));
  assert.ok(v.apparentBytes < 50_000, 'the outside file is not in the byte count');
  executeCleanup(receipt, f.policy, { now: NOW });
  assert.ok(existsSync(join(f.outside, 'huge.bin')));
  assert.ok(existsSync(join(f.outside, 'precious.txt')));
  cleanup(f);
});

test('INV-01: the root, a protected path, an ancestor of one and a sacred segment are refused', () => {
  const f = fixture({ protectedPaths: ['vault/keep'] });
  put(f.root, 'vault/keep/data.txt');
  put(f.root, 'vault/other/data.txt');
  put(f.root, 'home-copy/.ssh/known_hosts');
  put(f.root, 'free/data.txt');
  age(f.root);
  const receipt = planCleanup(f.policy, ['.', 'vault/keep', 'vault', 'home-copy', 'free'], { now: NOW });
  refusedWith(receipt, '.', 'INV-01', 'ROOT_ITSELF');
  refusedWith(receipt, 'vault/keep', 'INV-01', 'PROTECTED_PATH');
  refusedWith(receipt, 'vault', 'INV-01', 'PROTECTED_DESCENDANT');
  refusedWith(receipt, 'home-copy', 'INV-01', 'SACRED_SEGMENT');
  assert.equal(only(receipt, 'free').allowed, true);
  cleanup(f);
});

test('INV-02: an ignored secret or database anywhere inside blocks the delete; templates do not', () => {
  const f = fixture();
  put(f.root, 'wt-env/.env.local');
  put(f.root, 'wt-db/data/app.sqlite');
  put(f.root, 'wt-key/certs/server.pem');
  put(f.root, 'wt-template/.env.example');
  age(f.root);
  const receipt = planCleanup(f.policy, ['wt-env', 'wt-db', 'wt-key', 'wt-template'], { now: NOW });
  refusedWith(receipt, 'wt-env', 'INV-02', 'SENSITIVE_FILE');
  refusedWith(receipt, 'wt-db', 'INV-02', 'SENSITIVE_FILE');
  refusedWith(receipt, 'wt-key', 'INV-02', 'SENSITIVE_FILE');
  assert.equal(only(receipt, 'wt-template').allowed, true);
  cleanup(f);
});

test('INV-05: active locks, WAL files, pid files, leases and recent writes refuse; manifest lockfiles do not', () => {
  const f = fixture({ leasedPaths: ['leased/session'] });
  put(f.root, 'git-op/.git-like/index.lock');
  put(f.root, 'wal/store.db-wal');
  put(f.root, 'daemon/run/server.pid');
  put(f.root, 'leased/session/file.txt');
  put(f.root, 'deps/Cargo.lock');
  age(f.root);
  put(f.root, 'fresh/just-written.txt');
  const receipt = planCleanup(f.policy, ['git-op', 'wal', 'daemon', 'leased', 'deps', 'fresh'], { now: NOW });
  refusedWith(receipt, 'git-op', 'INV-05', 'ACTIVE_LOCK');
  refusedWith(receipt, 'wal', 'INV-05', 'ACTIVE_LOCK');
  refusedWith(receipt, 'daemon', 'INV-05', 'ACTIVE_LOCK');
  refusedWith(receipt, 'leased', 'INV-05', 'LEASED');
  refusedWith(receipt, 'fresh', 'INV-05', 'RECENT_ACTIVITY');
  assert.equal(only(receipt, 'deps').allowed, true);
  cleanup(f);
});

test('INV-05: min-age ignores install churn inside dependency dirs but not work beside them', () => {
  const f = fixture();
  put(f.root, 'session/notes.md');
  put(f.root, 'session/node_modules/pkg/index.js');
  age(f.root);
  utimesSync(join(f.root, 'session/node_modules/pkg/index.js'), NOW / 1000, NOW / 1000);
  assert.equal(only(planCleanup(f.policy, ['session'], { now: NOW }), 'session').allowed, true);
  utimesSync(join(f.root, 'session/notes.md'), NOW / 1000, NOW / 1000);
  refusedWith(planCleanup(f.policy, ['session'], { now: NOW }), 'session', 'INV-05', 'RECENT_ACTIVITY');
  cleanup(f);
});

test('INV-03: a dirty worktree, an untracked file, a broken .git marker and tracked files under a build dir refuse', () => {
  const f = fixture();
  const dirty = repoWithCommit(f.root, 'dirty');
  put(dirty, 'src/app.ts', 33);
  const untracked = repoWithCommit(f.root, 'untracked');
  put(untracked, 'new-idea.md');
  put(f.root, 'broken/.git', 1);
  const host = repoWithCommit(f.root, 'host');
  put(host, 'node_modules/vendored/fixture.js');
  git(host, 'add', '-f', 'node_modules/vendored/fixture.js');
  git(host, 'commit', '-q', '-m', 'vendor a fixture under a build-dir name');
  put(host, 'dist/out.js');
  age(f.root);
  const receipt = planCleanup(f.policy, ['dirty', 'untracked', 'broken', 'host/node_modules', 'host/dist'], { now: NOW });
  refusedWith(receipt, 'dirty', 'INV-03', 'DIRTY_WORKTREE');
  refusedWith(receipt, 'untracked', 'INV-03', 'DIRTY_WORKTREE');
  refusedWith(receipt, 'broken', 'INV-03', 'GIT_PROBE_FAILED');
  refusedWith(receipt, 'host/node_modules', 'INV-03', 'TRACKED_FILES');
  assert.equal(only(receipt, 'host/dist').allowed, true, 'an untracked build output in a checkout is fair game');
  cleanup(f);
});

test('INV-07: commits with no remote, unpushed commits and stashes refuse; a fully pushed clean clone is allowed', () => {
  const f = fixture();
  repoWithCommit(f.root, 'local-only');
  const origin = join(f.base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'ignore' });
  const pushed = repoWithCommit(f.root, 'pushed');
  git(pushed, 'remote', 'add', 'origin', origin);
  git(pushed, 'push', '-q', 'origin', 'main');
  const ahead = repoWithCommit(f.root, 'ahead');
  git(ahead, 'remote', 'add', 'origin', origin);
  git(ahead, 'fetch', '-q', 'origin');
  git(ahead, 'commit', '-q', '--allow-empty', '-m', 'not pushed');
  const stashed = repoWithCommit(f.root, 'stashed');
  git(stashed, 'remote', 'add', 'origin', origin);
  git(stashed, 'push', '-q', 'origin', 'main:stashed-main');
  put(stashed, 'src/app.ts', 40);
  git(stashed, 'stash', '-q');
  age(f.root);
  const receipt = planCleanup(f.policy, ['local-only', 'pushed', 'ahead', 'stashed'], { now: NOW });
  refusedWith(receipt, 'local-only', 'INV-07', 'COMMITS_WITHOUT_REMOTE');
  refusedWith(receipt, 'ahead', 'INV-07', 'UNPUSHED_COMMITS');
  refusedWith(receipt, 'stashed', 'INV-07', 'STASHED_WORK');
  assert.equal(only(receipt, 'pushed').allowed, true, codes(only(receipt, 'pushed')).join(','));
  cleanup(f);
});

test('INV-03/07 fail closed: a git probe that cannot answer refuses, never allows', () => {
  const f = fixture();
  repoWithCommit(f.root, 'repo');
  age(f.root);
  const broken: GitRunner = () => ({ ok: false, out: '' });
  refusedWith(planCleanup(f.policy, ['repo'], { now: NOW, git: broken }), 'repo', 'INV-03', 'GIT_PROBE_FAILED');
  cleanup(f);
});

test('INV-06: with tenants declared, a candidate sits in exactly one tenant and never is or holds a tenant root', () => {
  const f = fixture({ tenantRoots: ['tenants/a', 'tenants/b'] });
  put(f.root, 'tenants/a/cache/x.bin');
  put(f.root, 'tenants/b/cache/x.bin');
  put(f.root, 'shared/x.bin');
  age(f.root);
  const receipt = planCleanup(f.policy, ['tenants/a/cache', 'tenants/b', 'tenants', 'shared'], { now: NOW });
  assert.equal(only(receipt, 'tenants/a/cache').allowed, true);
  refusedWith(receipt, 'tenants/b', 'INV-06', 'TENANT_SPAN');
  refusedWith(receipt, 'tenants', 'INV-06', 'TENANT_SPAN');
  refusedWith(receipt, 'shared', 'INV-06', 'TENANT_SPAN');
  cleanup(f);
});

test('INV-04: a hard link shared outside the candidate is pinned, not reclaimable; overlapping targets are refused', () => {
  const f = fixture();
  const original = put(f.root, 'keep/model.bin', 20_000);
  mkdirSync(join(f.root, 'cache'));
  linkSync(original, join(f.root, 'cache/model-link.bin'));
  put(f.root, 'twice/one.bin', 8000);
  linkSync(join(f.root, 'twice/one.bin'), join(f.root, 'twice/two.bin'));
  age(f.root);
  const receipt = planCleanup(f.policy, ['cache', 'twice'], { now: NOW });
  const cache = only(receipt, 'cache');
  assert.equal(cache.pinnedBytes, lstatSync(original).blocks * 512);
  assert.equal(cache.allocatedBytes, lstatSync(join(f.root, 'cache')).blocks * 512, 'only the directory itself is freed');
  const twice = only(receipt, 'twice');
  assert.equal(twice.pinnedBytes, 0);
  const fileBlocks = lstatSync(join(f.root, 'twice/one.bin')).blocks * 512;
  assert.equal(twice.allocatedBytes, lstatSync(join(f.root, 'twice')).blocks * 512 + fileBlocks, 'both links inside: counted once');
  assert.throws(() => planCleanup(f.policy, ['cache', 'cache/model-link.bin'], { now: NOW }), /OVERLAPPING_TARGETS/);
  assert.throws(() => planCleanup(f.policy, ['cache', 'cache'], { now: NOW }), /OVERLAPPING_TARGETS/);
  executeCleanup(receipt, f.policy, { now: NOW });
  assert.ok(existsSync(original), 'the outside link keeps its bytes');
  cleanup(f);
});

test('INV-08: a truncated walk, an unreadable dir and a missing target refuse; partial walks prove nothing', () => {
  const f = fixture({ maxEntries: 5 });
  for (let i = 0; i < 12; i += 1) put(f.root, `many/f${i}.txt`);
  put(f.root, 'locked/inner/secret-ish.txt');
  age(f.root);
  chmodSync(join(f.root, 'locked/inner'), 0o000);
  const receipt = planCleanup(f.policy, ['many', 'locked', 'not-there'], { now: NOW });
  refusedWith(receipt, 'many', 'INV-08', 'WALK_TRUNCATED');
  if (process.getuid?.() !== 0) refusedWith(receipt, 'locked', 'INV-08', 'UNREADABLE_DIR');
  refusedWith(receipt, 'not-there', 'INV-08', 'MISSING');
  chmodSync(join(f.root, 'locked/inner'), 0o755);
  cleanup(f);
});

test('INV-08: execution refuses a tampered receipt, a re-hashed forgery, a non-dry-run, another policy and a changed disk', () => {
  const f = fixture();
  put(f.root, 'cache/a.bin', 1000);
  put(f.root, 'blocked/.env', 10);
  age(f.root);
  const receipt = planCleanup(f.policy, ['cache', 'blocked'], { now: NOW });
  assert.equal(receipt.allowedCount, 1);
  const refusesWith = (fn: () => unknown, code: string): void => {
    assert.throws(fn, (e: unknown) => e instanceof DiskInvariantError && e.code === code, code);
  };
  refusesWith(() => executeCleanup({ ...receipt, reclaimableAllocatedBytes: receipt.reclaimableAllocatedBytes * 10 }, f.policy, { now: NOW }),
    'RECEIPT_TAMPERED');
  const flipped = receipt.candidates.map((c) => ({ ...c, allowed: true, refusals: [] }));
  const forged = { ...receipt, candidates: flipped, allowedCount: 2, refusedCount: 0 };
  refusesWith(() => executeCleanup(forged, f.policy, { now: NOW }), 'RECEIPT_TAMPERED');
  const { id: _old, ...body } = forged;
  const rehashed = { ...body, id: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
  refusesWith(() => executeCleanup(rehashed, f.policy, { now: NOW }), 'STALE_PLAN');
  const notDry = structuredClone(receipt);
  Object.assign(notDry, { mode: 'execute' });
  refusesWith(() => executeCleanup(notDry, f.policy, { now: NOW }), 'NOT_A_DRY_RUN');
  refusesWith(() => executeCleanup(receipt, { ...f.policy, protectedPaths: ['elsewhere'] }, { now: NOW }), 'POLICY_MISMATCH');
  put(f.root, 'cache/late-write.txt');
  refusesWith(() => executeCleanup(receipt, f.policy, { now: NOW }), 'STALE_PLAN');
  assert.ok(existsSync(join(f.root, 'cache/a.bin')), 'a refused execution deletes nothing');
  assert.ok(existsSync(join(f.root, 'blocked/.env')), 'the forged candidate survives');
  cleanup(f);
});

test('policy files: unknown keys, a relative root and non-string lists are refused; defaults are fail-closed', () => {
  assert.throws(() => parseCleanupPolicy('{"root":"/srv/x","protectedPath":["a"]}'), /unknown keys: protectedPath/);
  assert.throws(() => parseCleanupPolicy('{"root":"relative/x"}'), /absolute/);
  assert.throws(() => parseCleanupPolicy('{"root":"/srv/x","leasedPaths":[1]}'), /non-string/);
  const parsed = parseCleanupPolicy('{"root":"/srv/x"}');
  assert.equal(parsed.minAgeMs, 48 * 3_600_000);
  assert.deepEqual(parsed.protectedPaths, []);
});
