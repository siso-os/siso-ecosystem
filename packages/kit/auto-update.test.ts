// auto-update E2E over real temp git repos: a dirty tree is refused, a green update lands on kit/vX.Y.Z ready to
// auto-merge with main untouched, and a red verify or a frozen path rolls the branch back with main untouched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { addGraftModule } from './adopt.ts';
import { applyUpdate, checkUpdates, deliverEdge, edgeRef, upgradeModulesByPr } from './auto-update.ts';

const git = (cwd: string, ...args: string[]): string => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
const node = (code: string): string[] => [process.execPath, '-e', code];
const WRITE_KIT = node("require('fs').writeFileSync('kit-file.txt', 'v9\\n')");

const writeLock = (dir: string, bedrockRef: string): void => {
  const params = { name: 'c', role: 'client', liveHosts: [], trunks: [], owners: [] };
  const where = { kitRoot: '../siso-ecosystem', bedrock: '../siso-ecosystem' };
  writeFileSync(join(dir, 'kit.lock'), JSON.stringify({ schema: 'siso.kit-lock/2', kitVersion: '1.0.0', ...where, bedrockRef, params, files: {} }));
};
function repo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-autoupdate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', '');
  git(dir, 'config', 'user.name', 'kit');
  writeFileSync(join(dir, 'kit-file.txt'), 'v1\n');
  writeLock(dir, 'a'.repeat(40));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('checkUpdates: kit.lock drift fails closed with a structured report; in step is up to date', (t) => {
  const dir = repo(t);
  const drift = checkUpdates(dir, { upstreamVersion: '9.0.0', minFreeGb: 0 });
  assert.equal(drift.schema, 'siso.autoupdate-check/1');
  assert.equal(drift.upToDate, false);
  assert.deepEqual(drift.findings.map((f) => f.code), ['KIT_DRIFT']);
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
  writeLock(dir, pin);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'pin');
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
  rmSync(join(dir, 'kit.lock'));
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

// ---- copied modules ----------------------------------------------------------------------------------------------------
const CHECK = "import assert from 'node:assert/strict';\nimport { first } from './vaccine.ts';\nassert.ok(first > 0);\n";
const source = (first: number, last: number): string => `export const first = ${first};\n\nexport const middle = 0;\n\nexport const last = ${last};\n`;

/** An upstream and a client of it, both with a bare origin, and a stand-in `gh` that records each pull request it is asked for. */
function clientOfModules(t: TestContext) {
  const kit = kitRepo(t), client = repo(t), bare = mkdtempSync(join(tmpdir(), 'siso-client-origin-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  const release = (code: string): void => {
    mkdirSync(join(kit.dir, 'packages/vaccines'), { recursive: true });
    writeFileSync(join(kit.dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    writeFileSync(join(kit.dir, 'packages/vaccines/vaccine.ts'), code);
    writeFileSync(join(kit.dir, 'packages/vaccines/vaccine.test.ts'), CHECK);
    git(kit.dir, 'add', '-A'); git(kit.dir, 'commit', '-qm', 'release'); kit.push();
  };
  release(source(1, 1));
  addGraftModule('vaccines', client, kit.dir);
  const mine = join(client, 'ops/graft/vaccines/vaccine.ts');
  const save = (code: string): void => {
    writeFileSync(mine, code);
    git(client, 'add', '-A'); git(client, 'commit', '-qm', 'client'); git(client, 'push', '-q', 'origin', 'main');
  };
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git(client, 'remote', 'add', 'origin', bare);
  save(readFileSync(mine, 'utf8'));
  const gh = join(bare, 'gh'), asked = join(bare, 'asked');
  writeFileSync(gh, [
    '#!/bin/sh',
    `[ "$2" = list ] && { cat "${bare}/open" 2>/dev/null; exit 0; }`,
    `[ -f "${bare}/down" ] && exit 1`,
    `printf '%s\\n' "$@" > "${asked}"`,
    `echo https://example.invalid/pull/1 | tee "${bare}/open"`,
  ].join('\n'), { mode: 0o755 });
  const upgrade = () => upgradeModulesByPr(client, { kitRoot: kit.dir, gh });
  const branches = (): string => git(bare, 'branch', '--list', 'upstream/*');
  return { kit, client, bare, release, save, mine, upgrade, branches, asked: () => readFileSync(asked, 'utf8').split('\n') };
}

test('a new upstream version arrives as a tested pull request that keeps the client\'s edit, once', (t) => {
  const c = clientOfModules(t);
  assert.deepEqual([c.upgrade().reason, c.branches()], ['UP_TO_DATE', '']);
  c.save(source(1, 9));
  c.release(source(2, 1));
  writeFileSync(join(c.client, 'wip.txt'), 'another agent is mid-edit\n');
  const r = c.upgrade();
  assert.deepEqual([r.ok, r.draft, r.url], [true, false, 'https://example.invalid/pull/1'], r.reason);
  assert.deepEqual([r.upgraded, r.kept], [['vaccines'], ['ops/graft/vaccines/vaccine.ts']]);
  assert.equal(git(c.bare, 'show', `${r.branch ?? ''}:ops/graft/vaccines/vaccine.ts`), source(2, 9).trim());
  assert.ok(c.asked().includes(r.branch ?? '') && !c.asked().includes('--draft'));
  assert.deepEqual([git(c.client, 'status', '--porcelain'), git(c.client, 'branch', '--list', 'upstream/*')], ['?? wip.txt', '']);
  assert.equal(readFileSync(c.mine, 'utf8'), source(1, 9), 'the checked-out copy is not touched');
  c.release(source(3, 1));
  assert.deepEqual([c.upgrade().reason, c.branches().split('\n').length], ['ALREADY_OPEN', 1], 'the next version waits for this one');
});

test('a pull request a person must settle is a draft: both sides marked, or a module test that fails', (t) => {
  const c = clientOfModules(t);
  c.save(source(5, 1));
  c.release(source(2, 1));
  const r = c.upgrade();
  assert.deepEqual([r.ok, r.draft, r.conflicts?.length], [true, true, 1], r.reason);
  assert.match(git(c.bare, 'show', `${r.branch ?? ''}:ops/graft/vaccines/vaccine.ts`), /<<<<<<< yours\nexport const first = 5;/);
  assert.ok(c.asked().includes('--draft') && c.asked().some((line) => line.includes('To settle here')));

  const red = clientOfModules(t);
  red.release(source(-1, 1));
  assert.deepEqual([red.upgrade().draft, red.asked().some((line) => line.includes('Tests that fail'))], [true, true]);
});

test('a pull request that could not be opened leaves no branch behind, so the next run can try again', (t) => {
  const c = clientOfModules(t);
  c.release(source(2, 1));
  writeFileSync(join(c.bare, 'down'), '');
  assert.deepEqual([c.upgrade().ok, c.branches(), git(c.client, 'branch', '--list', 'upstream/*')], [false, '', '']);
  rmSync(join(c.bare, 'down'));
  assert.equal(c.upgrade().ok, true);
  assert.equal(upgradeModulesByPr(repo(t), { kitRoot: c.kit.dir }).ok, false, 'a client with no origin says so');
});
