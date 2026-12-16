// auto-update E2E over real temp git repos: a dirty tree is refused, a green update lands on kit/vX.Y.Z ready to
// auto-merge with main untouched, and a red verify or a frozen path rolls the branch back with main untouched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyUpdate, checkUpdates, defaultSyncs, deliverEdge, edgeRef } from './auto-update.ts';

const git = (cwd: string, ...args: string[]): string => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
const node = (code: string): string[] => [process.execPath, '-e', code];
const WRITE_KIT = node("require('fs').writeFileSync('kit-file.txt', 'v9\\n')");

function repo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-autoupdate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', '');
  git(dir, 'config', 'user.name', 'kit');
  writeFileSync(join(dir, 'kit-file.txt'), 'v1\n');
  writeFileSync(join(dir, 'agent-kit.lock'), JSON.stringify({ kitVersion: '1.0.0' }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('checkUpdates: agent-kit.lock drift fails closed with a structured report; in step is up to date', (t) => {
  const dir = repo(t);
  const drift = checkUpdates(dir, { upstreamVersion: '9.0.0', minFreeGb: 0 });
  assert.equal(drift.schema, 'siso.autoupdate-check/1');
  assert.equal(drift.upToDate, false);
  assert.deepEqual(drift.findings.map((f) => f.code), ['AGENT_KIT_DRIFT']);
  assert.equal(checkUpdates(dir, { upstreamVersion: '1.0.0', minFreeGb: 0 }).upToDate, true);
  assert.deepEqual(checkUpdates(dir, { upstreamVersion: '1.0.0', minFreeGb: 1e9 }).findings.map((f) => f.code), ['DISK_BELOW_FLOOR']);
});

test('applyUpdate refuses a dirty work tree and creates no branch', (t) => {
  const dir = repo(t);
  writeFileSync(join(dir, 'local.txt'), 'wip\n');
  const r = applyUpdate(dir, { upstreamVersion: '9.0.0', minFreeGb: 0, syncCmds: [WRITE_KIT], verifyCmd: node('') });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /^DIRTY_WORKTREE/);
  assert.equal(git(dir, 'branch', '--list', 'kit/*'), '');
});

test('a green verify lands on kit/v9.0.0, ready to auto-merge, with main untouched and checked out', (t) => {
  const dir = repo(t);
  const mainBefore = git(dir, 'rev-parse', 'main');
  const dry = applyUpdate(dir, { upstreamVersion: '9.0.0', minFreeGb: 0, dryRun: true, syncCmds: [WRITE_KIT], verifyCmd: node('') });
  assert.equal(dry.dryRun, true);
  assert.equal(git(dir, 'branch', '--list', 'kit/*'), '', 'a dry run creates nothing');
  const r = applyUpdate(dir, { upstreamVersion: '9.0.0', minFreeGb: 0, syncCmds: [WRITE_KIT], verifyCmd: node('') });
  assert.deepEqual([r.ok, r.branch, r.readyToAutoMerge], [true, 'kit/v9.0.0', true]);
  assert.equal(git(dir, 'rev-parse', 'main'), mainBefore);
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(readFileSync(join(dir, 'kit-file.txt'), 'utf8'), 'v1\n');
  assert.equal(git(dir, 'show', 'kit/v9.0.0:kit-file.txt'), 'v9');
});

test('a red verify rolls back: the branch is deleted, main and the tree are untouched', (t) => {
  const dir = repo(t);
  const mainBefore = git(dir, 'rev-parse', 'main');
  const r = applyUpdate(dir, { upstreamVersion: '9.0.0', minFreeGb: 0, syncCmds: [WRITE_KIT], verifyCmd: node('process.exit(1)') });
  assert.deepEqual([r.ok, r.rolledBack], [false, true]);
  assert.match(r.reason ?? '', /^VERIFY_FAILED/);
  assert.equal(git(dir, 'rev-parse', 'main'), mainBefore);
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(dir, 'branch', '--list', 'kit/*'), '');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(dir, 'kit-file.txt'), 'utf8'), 'v1\n');
});

test('a sync that writes a frozen LIVE path is blocked and rolled back', (t) => {
  const dir = repo(t);
  const live = node("require('fs').mkdirSync('LIVE'); require('fs').writeFileSync('LIVE/prod.txt', 'x')");
  const r = applyUpdate(dir, { upstreamVersion: '9.0.0', minFreeGb: 0, syncCmds: [live], verifyCmd: node('') });
  assert.deepEqual([r.ok, r.rolledBack], [false, true]);
  assert.match(r.reason ?? '', /^FROZEN_PATH_BLOCKED: LIVE\/prod\.txt/);
  assert.equal(existsSync(join(dir, 'LIVE')), false);
  mkdirSync(join(dir, 'ops'));
  writeFileSync(join(dir, 'ops', 'keep.txt'), 'x');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'ops');
  const custom = node("require('fs').writeFileSync('ops/keep.txt', 'y')");
  const blocked = applyUpdate(dir, { upstreamVersion: '9.0.0', minFreeGb: 0, syncCmds: [custom], verifyCmd: node(''), frozen: ['ops/'] });
  assert.match(blocked.reason ?? '', /^FROZEN_PATH_BLOCKED: ops\/keep\.txt/);
});

test('defaultSyncs passes explicit --source and --kit-version to agent-kit and supports initial enrollment', (t) => {
  const dir = repo(t);
  const withLock = defaultSyncs(dir, '2.4.0');
  assert.equal(withLock.length, 1);
  assert.ok(withLock[0]?.includes('--source'));
  assert.ok(withLock[0]?.includes('--kit-version'));
  assert.ok(withLock[0]?.includes('2.4.0'));
  rmSync(join(dir, 'agent-kit.lock'));
  assert.equal(defaultSyncs(dir, '2.4.0', false).length, 0);
  const enrolled = defaultSyncs(dir, '2.4.0', true);
  assert.equal(enrolled.length, 1);
  assert.ok(enrolled[0]?.includes('--kit-version'));
});

// ---- edge channel ----------------------------------------------------------------------------------------------------
/** A kit checkout with a bare remote: `push` publishes HEAD so it is on a remote-tracking branch. */
function kitRepo(t: TestContext): { dir: string; head: () => string; push: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'siso-edge-kit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git'), dir = join(root, 'kit');
  spawnSync('git', ['init', '-q', '--bare', remote]);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', '');
  git(dir, 'config', 'user.name', 'kit');
  git(dir, 'remote', 'add', 'origin', remote);
  writeFileSync(join(dir, 'k.txt'), 'kit\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'kit');
  return { dir, head: () => git(dir, 'rev-parse', 'HEAD'), push: () => { git(dir, 'push', '-q', 'origin', 'main'); git(dir, 'fetch', '-q', 'origin'); } };
}
const clientAt = (t: TestContext, pin: string): string => {
  const dir = repo(t);
  const params = { name: 'c', role: 'client', liveHosts: [], trunks: [], owners: [] };
  const where = { kitRoot: '../siso-ecosystem', bedrock: '../siso-ecosystem' };
  const lock = { schema: 'siso.kit-lock/2', kitVersion: '1.0.0', ...where, bedrockRef: pin, params, files: {} };
  writeFileSync(join(dir, 'kit.lock'), JSON.stringify(lock));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'pin');
  return dir;
};
const pinTo = (ref: string): string[] =>
  node(`const fs=require('fs');const l=JSON.parse(fs.readFileSync('kit.lock','utf8'));l.bedrockRef='${ref}';fs.writeFileSync('kit.lock',JSON.stringify(l))`);

test('edgeRef: only a committed, pushed kit commit is deliverable', (t) => {
  const kit = kitRepo(t);
  assert.deepEqual(edgeRef(kit.dir).findings.map((f) => f.code), ['KIT_UNPUBLISHED'], 'an unpushed commit cannot be checked out by CI');
  kit.push();
  assert.deepEqual(edgeRef(kit.dir).findings, []);
  writeFileSync(join(kit.dir, 'k.txt'), 'edited\n');
  assert.deepEqual(edgeRef(kit.dir).findings.map((f) => f.code), ['KIT_DIRTY']);
});

test('deliverEdge lands kit/edge-<sha7> from HEAD with a completed doctor; the checked-out tree, dirty or not, is untouched', (t) => {
  const kit = kitRepo(t);
  kit.push();
  const ref = kit.head();
  const client = clientAt(t, 'a'.repeat(40));
  writeFileSync(join(client, 'wip.txt'), 'another agent is mid-edit\n');
  const mainBefore = git(client, 'rev-parse', 'main');
  const doctor = node("process.stdout.write(JSON.stringify({ok:false,findings:[{rule:'r1'},{rule:'r1'},{rule:'r2'}]}));process.exit(1)");
  const dry = deliverEdge(client, { kitRoot: kit.dir, dryRun: true });
  assert.equal(dry.branch, `kit/edge-${ref.slice(0, 7)}`);
  assert.equal(git(client, 'branch', '--list', 'kit/*'), '', 'a dry run creates nothing');
  const r = deliverEdge(client, { kitRoot: kit.dir, syncCmds: [pinTo(ref)], doctorCmd: doctor });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.readyToAutoMerge, false);
  assert.equal(r.findings, 3, 'findings are reported, not blocking');
  assert.deepEqual(r.topRules, [['r1', 2], ['r2', 1]]);
  assert.match(git(client, 'show', `${r.branch ?? ''}:kit.lock`), new RegExp(ref));
  assert.equal(git(client, 'rev-parse', 'main'), mainBefore);
  assert.equal(readFileSync(join(client, 'wip.txt'), 'utf8'), 'another agent is mid-edit\n');
  assert.equal(git(client, 'worktree', 'list').split('\n').length, 1, 'the temp worktree is gone');
  const again = deliverEdge(client, { kitRoot: kit.dir, syncCmds: [pinTo(ref)], doctorCmd: doctor });
  assert.match(again.reason ?? '', /BRANCH_EXISTS/);
});

test('deliverEdge rolls back on a crashed doctor or a failed sync, and is a no-op when already pinned', (t) => {
  const kit = kitRepo(t);
  kit.push();
  const ref = kit.head();
  const client = clientAt(t, 'b'.repeat(40));
  const crashed = deliverEdge(client, { kitRoot: kit.dir, syncCmds: [pinTo(ref)], doctorCmd: node("throw new Error('boom')") });
  assert.equal(crashed.ok, false);
  assert.match(crashed.reason ?? '', /DOCTOR_CRASHED/);
  assert.equal(git(client, 'branch', '--list', 'kit/*'), '', 'the branch is deleted');
  const badSync = deliverEdge(client, { kitRoot: kit.dir, syncCmds: [node('process.exit(3)')] });
  assert.match(badSync.reason ?? '', /SYNC_FAILED/);
  assert.equal(git(client, 'branch', '--list', 'kit/*'), '');
  const pinned = clientAt(t, ref);
  assert.equal(deliverEdge(pinned, { kitRoot: kit.dir }).reason, 'UP_TO_DATE');
});

test('missing locks and a remote with no release cannot claim freshness', (t) => {
  const dir = repo(t);
  rmSync(join(dir, 'agent-kit.lock'));
  const result = checkUpdates(dir, { remote: dir, minFreeGb: 0 });
  assert.equal(result.upToDate, false);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'missing kit');
  const blocked = applyUpdate(dir, { remote: dir, minFreeGb: 0, verifyCmd: node('') });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason ?? '', /No published version/);
  assert.equal(git(dir, 'branch', '--list', 'kit/*'), '');
  assert.deepEqual(result.findings.map(f => f.code), ['UPSTREAM_UNKNOWN', 'KIT_MISSING']);
});

test('edge approval requires the pinned commit, a clean doctor, and a green, read-only verify', (t) => {
  const kit = kitRepo(t);
  kit.push();
  const ref = kit.head(), doctorCmd = node('console.log(JSON.stringify({ok:true,findings:[]}))');
  for (const [verify, ready] of [['git diff --exit-code HEAD && git show HEAD:kit.lock | grep ' + ref, true],
    ['exit 1', false], ['echo drift > kit-file.txt', false]] as const) {
    const client = clientAt(t, 'c'.repeat(40));
    writeFileSync(join(client, 'package.json'), JSON.stringify({ scripts: { verify } }));
    git(client, 'add', 'package.json');
    git(client, 'commit', '-qm', 'verification');
    const start = performance.now();
    const result = deliverEdge(client, { kitRoot: kit.dir, syncCmds: [pinTo(ref)], doctorCmd });
    assert.ok(typeof result.ms === 'number' && result.ms >= 0 && result.ms <= Math.ceil(performance.now() - start));
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.readyToAutoMerge, ready, verify);
    assert.equal(git(client, 'show', (result.branch ?? '') + ':kit-file.txt'), 'v1');
  }
});
