// auto-update E2E tests over temp git repos covering unattended delivery safety guarantees.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test, type TestContext } from 'node:test';
import { checkUpdates, deliverEdge, deliverMain, edgeRef } from './auto-update.ts';
import * as kit from './index.ts';
import { init, KIT_ROOT } from './kit.ts';
import { fastInitGitRepo } from '../testloop/fast-git-template.api.ts';

// Hundreds of git calls: none of them reads this machine's settings or tidies up behind our back.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false' });
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};
const node = (code: string): string[] => [process.execPath, '-e', code];
const DOCTOR_OK = ['echo', '{"ok":true,"findings":[]}'];
const pinTo = (ref: string): string[] =>
  ['/bin/sh', '-c', `sed 's/"bedrockRef": *"[^"]*"/"bedrockRef": "${ref}"/' kit.lock > kit.lock.new && mv kit.lock.new kit.lock`];

const lockJson = (bedrockRef: string, extra: Record<string, unknown> = {}): string => JSON.stringify({
  schema: 'siso.kit-lock/2', kitVersion: '1.0.0', kitRoot: '.bedrock', bedrock: '.bedrock', bedrockRef, files: {},
  params: { name: 'c', role: 'client', liveHosts: [], trunks: ['main'], owners: [], ...extra },
}, null, 2);

const MADE = mkdtempSync(join(tmpdir(), 'siso-made-'));
after(() => { rmSync(MADE, { recursive: true, force: true }); });
/** A folder with a repo and its remote: made once for each `key`, and every test gets a copy that points at its own remote. */
function copyOf(t: TestContext, key: string, repo: string, remote: string, make: (root: string) => void): string {
  const first = join(MADE, encodeURIComponent(key).slice(0, 200)), root = mkdtempSync(join(tmpdir(), 'siso-deliver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (!existsSync(first)) { mkdirSync(first); make(first); }
  cpSync(first, root, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  const config = join(root, repo, '.git/config');
  writeFileSync(config, readFileSync(config, 'utf8').replace(join(first, remote), join(root, remote)));
  return root;
}

function kitRepo(t: TestContext): { dir: string; head: () => string; push: (branch?: string) => void } {
  const dir = join(copyOf(t, 'kit', 'kit', 'remote.git', makeKit), 'kit');
  const push = (branch = 'main'): void => {
    git(dir, 'push', '-q', '--tags', 'origin', branch);
    git(dir, 'fetch', '-q', '--tags', 'origin');
  };
  return { dir, head: () => git(dir, 'rev-parse', 'HEAD'), push };
}
function makeKit(root: string): void {
  const remote = join(root, 'remote.git'), dir = join(root, 'kit');
  fastInitGitRepo(remote, { bare: true });
  fastInitGitRepo(dir, { config: { 'user.email': 'k@localhost.invalid', 'user.name': 'kit' } });
  git(dir, 'remote', 'add', 'origin', remote);
  writeFileSync(join(dir, 'k.txt'), 'v1\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'v1');
  git(dir, 'tag', 'v1.0.0');
}

function clientWithOrigin(t: TestContext, pin: string, params: Record<string, unknown> = {}): { dir: string; remote: string; base: string } {
  const lock = lockJson(pin, params), root = copyOf(t, `client ${createHash('sha256').update(lock).digest('hex')}`, 'repo', 'origin.git',
    (at) => { makeClient(at, lock); });
  const dir = join(root, 'repo');
  return { dir, remote: join(root, 'origin.git'), base: git(dir, 'rev-parse', 'HEAD') };
}
function makeClient(root: string, lock: string): void {
  const remote = join(root, 'origin.git'), dir = join(root, 'repo');
  fastInitGitRepo(remote, { bare: true });
  fastInitGitRepo(dir, { config: { 'user.email': 'c@localhost.invalid', 'user.name': 'client' } });
  git(dir, 'remote', 'add', 'origin', remote);
  writeFileSync(join(dir, 'kit-file.txt'), 'v1\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(dir, 'kit.lock'), lock);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'tmp-client', version: '0.0.0', type: 'module',
    scripts: { verify: "echo 'strict-test-assert: GREEN (2 tests, 2 pass, 0 fail, 0 skipped, 0 todo, 0 cancelled)'" },
  }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'fetch', '-q', 'origin');
}

test('1: applyUpdate and apply CLI are removed; checkUpdates still reports drift and missing locks', (t) => {
  assert.equal('applyUpdate' in kit, false);
  assert.equal(kit.autoupdateMain(['apply']), 2);
  assert.equal(kit.autoupdateMain(['check', '--repo', mkdtempSync(join(tmpdir(), 'siso-no-lock-')), '--min-free-gb', '0']), 1);
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const drift = checkUpdates(c.dir, { upstreamVersion: '9.0.0', minFreeGb: 0 });
  assert.deepEqual([drift.schema, drift.upToDate, drift.findings.map((f) => f.code)], ['siso.autoupdate-check/1', false, ['KIT_DRIFT']]);
  assert.equal(checkUpdates(c.dir, { upstreamVersion: '1.0.0', minFreeGb: 0 }).upToDate, true);
  assert.deepEqual(checkUpdates(c.dir, { upstreamVersion: '1.0.0', minFreeGb: 1e9 }).findings.map((f) => f.code), ['DISK_BELOW_FLOOR']);
  rmSync(join(c.dir, 'kit.lock'));
  assert.deepEqual(checkUpdates(c.dir, { remote: c.dir, minFreeGb: 0 }).findings.map((f) => f.code), ['UPSTREAM_UNKNOWN', 'KIT_MISSING']);
});

test('2: deliverEdge fetches origin/<default> and ignores checked-out feat/wip, returning base sha', (t) => {
  const k = kitRepo(t);
  k.push();
  const ref = k.head();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const ahead = mkdtempSync(join(tmpdir(), 'siso-ahead-'));
  t.after(() => rmSync(ahead, { recursive: true, force: true }));
  git(ahead, 'clone', '-q', c.remote, join(ahead, 'w'));
  const w = join(ahead, 'w');
  git(w, 'config', 'user.email', 'a@localhost.invalid');
  git(w, 'config', 'user.name', 'ahead');
  writeFileSync(join(w, 'from-origin.txt'), 'latest\n');
  git(w, 'add', 'from-origin.txt');
  git(w, 'commit', '-q', '-m', 'origin advance');
  git(w, 'push', '-q', 'origin', 'main');
  const originTip = git(w, 'rev-parse', 'HEAD');
  git(c.dir, 'checkout', '-q', '-b', 'feat/wip');
  writeFileSync(join(c.dir, 'wip.txt'), 'local wip\n');
  git(c.dir, 'add', 'wip.txt');
  git(c.dir, 'commit', '-q', '-m', 'wip');
  const r = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(ref)], doctorCmd: DOCTOR_OK });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.base, originTip);
  const files = git(c.dir, 'ls-tree', '-r', '--name-only', r.branch ?? '').split('\n');
  assert.equal(files.includes('from-origin.txt'), true);
  assert.equal(files.includes('wip.txt'), false);
  const noOrig = mkdtempSync(join(tmpdir(), 'siso-no-orig-'));
  t.after(() => rmSync(noOrig, { recursive: true, force: true }));
  fastInitGitRepo(noOrig);
  assert.match(deliverEdge(noOrig, { kitRoot: k.dir }).reason ?? '', /^NO_ORIGIN:/);
});

test('3: broken package-lock.json fails with INSTALL_FAILED and preserves tail output', (t) => {
  const k = kitRepo(t);
  k.push();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  writeFileSync(join(c.dir, 'package-lock.json'), '{not-valid-json');
  git(c.dir, 'add', 'package-lock.json');
  git(c.dir, 'commit', '-q', '-m', 'bad lock');
  git(c.dir, 'push', '-q', 'origin', 'main');
  const r = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd: DOCTOR_OK });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /^INSTALL_FAILED: exit \d+/);
  assert.equal(git(c.dir, 'branch', '--list', 'kit/*'), '');
});

test('4: failed verify returns bounded verifyReason with TAP failure; spawn error is preserved', (t) => {
  const k = kitRepo(t);
  k.push();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const tap = [
    'TAP version 13',
    'not ok 1 - boom-case',
    '  ---',
    '  error: expected 1 to equal 2',
    '  ...',
    ...Array.from({ length: 35 }, (_, i) => `ok ${i + 2} - filler-${i}`),
    '# tests 36',
    '# pass 35',
    '# fail 1',
  ].join('\n');
  writeFileSync(join(c.dir, 'fail.mjs'), `process.stdout.write(${JSON.stringify(tap)}); process.exit(1);\n`);
  writeFileSync(join(c.dir, 'package.json'), JSON.stringify({ name: 't', version: '0.0.0', scripts: { verify: 'node fail.mjs' } }));
  git(c.dir, 'add', '-A');
  git(c.dir, 'commit', '-q', '-m', 'red verify');
  git(c.dir, 'push', '-q', 'origin', 'main');
  const r = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd: DOCTOR_OK });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.readyToAutoMerge, false);
  assert.match(r.verifyReason ?? '', /^VERIFY_FAILED: exit 1\n/);
  assert.match(r.verifyReason ?? '', /boom-case :: expected 1 to equal 2/);
  assert.ok((r.verifyReason ?? '').split('\n').length <= 21);
  const bad = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd: ['/nonexistent/doctor-bin'] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason ?? '', /^DOCTOR_CRASHED:.*ENOENT/);
});

test('5: child env is allowlisted (no GH_TOKEN or secrets) unless listed in SISO_DELIVER_ENV', (t) => {
  const k = kitRepo(t);
  k.push();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const doctor = node(`
    const bad = ['GH_TOKEN', 'SECRET_KEY'].filter((x) => process.env[x] !== undefined);
    const findings = bad.map((x) => ({ rule: 'LEAK_' + x }));
    const seen = { rule: 'SAW_CUSTOM_OK', file: 'web/package.json', message: 'old', fix: 'take new' };
    if (process.env.CUSTOM_OK) findings.push({ ...seen, line: 1 }, { ...seen, line: 2 }, ...['B', 'C', 'D', 'E', 'F'].map((rule) => ({ rule })));
    if (process.env.TZ !== 'UTC') findings.push({ rule: 'BAD_TZ' });
    if (!process.env.SISO_KIT) findings.push({ rule: 'NO_SISO_KIT' });
    console.log(JSON.stringify({ ok: findings.length === 0, findings }));
  `);
  const verifyScript = `node -e "if(process.env.GH_TOKEN||process.env.SECRET_KEY)process.exit(9);`
    + "console.log('strict-test-assert: GREEN (1 tests, 1 pass, 0 fail, 0 skipped, 0 todo, 0 cancelled)')\"";
  writeFileSync(join(c.dir, 'package.json'), JSON.stringify({ name: 't', version: '0.0.0', scripts: { verify: verifyScript } }));
  git(c.dir, 'add', 'package.json');
  git(c.dir, 'commit', '-q', '-m', 'env check');
  git(c.dir, 'push', '-q', 'origin', 'main');
  const prev = { GH_TOKEN: process.env['GH_TOKEN'], SECRET_KEY: process.env['SECRET_KEY'], CUSTOM_OK: process.env['CUSTOM_OK'],
    SISO_DELIVER_ENV: process.env['SISO_DELIVER_ENV'] };
  t.after(() => { for (const [k2, v] of Object.entries(prev)) if (v === undefined) delete process.env[k2]; else process.env[k2] = v; });
  process.env['GH_TOKEN'] = 'secret-tok';
  process.env['SECRET_KEY'] = 'secret-key';
  process.env['CUSTOM_OK'] = 'hello';
  delete process.env['SISO_DELIVER_ENV'];
  const r1 = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd: doctor });
  assert.equal(r1.ok, true, r1.reason);
  assert.equal(r1.findings, 0, JSON.stringify(r1.topRules));
  assert.equal(r1.readyToAutoMerge, true, r1.verifyReason);
  process.env['SISO_DELIVER_ENV'] = 'CUSTOM_OK';
  const r2 = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd: doctor });
  assert.deepEqual([r2.findings, r2.topRules?.[0]], [7, ['SAW_CUSTOM_OK', 2]]);
  const words = { rule: 'SAW_CUSTOM_OK', file: 'web/package.json', message: 'old', fix: 'take new' };
  assert.deepEqual(r2.first, [words, { rule: 'B' }, { rule: 'C' }, { rule: 'D' }, { rule: 'E' }], 'one of each rule, five at most');
  assert.deepEqual(r1.first, []);
});

describe('deliverEdge parallel checks', { concurrency: 4 }, () => {

test('5b: the native tools that the caller built reach the gates, so no older one on the machine judges the client', (t) => {
  const k = kitRepo(t);
  k.push();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const doctor = node(`
    const findings = process.env.SISO_NATIVE_BIN_DIR === '/built/for/this/release' ? [] : [{ rule: 'OLD_TOOLS' }];
    console.log(JSON.stringify({ ok: findings.length === 0, findings }));
  `);
  const prev = process.env['SISO_NATIVE_BIN_DIR'];
  t.after(() => { if (prev === undefined) delete process.env['SISO_NATIVE_BIN_DIR']; else process.env['SISO_NATIVE_BIN_DIR'] = prev; });
  process.env['SISO_NATIVE_BIN_DIR'] = '/built/for/this/release';
  const r = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd: doctor });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.findings, 0);
});

test('6: protected paths block live/frozen in any case and kit.lock params.protectedPaths, naming them', (t) => {
  const k = kitRepo(t);
  k.push();
  const c = clientWithOrigin(t, 'a'.repeat(40), { protectedPaths: ['db/migrations/'] });
  const sneaky = node(`
    const fs = require('fs');
    fs.mkdirSync('Live', { recursive: true }); fs.writeFileSync('Live/x.txt', '1');
    fs.mkdirSync('FROZEN', { recursive: true }); fs.writeFileSync('FROZEN/y.txt', '2');
    fs.mkdirSync('db/migrations', { recursive: true }); fs.writeFileSync('db/migrations/999.sql', 'DROP;');
  `);
  const r = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [sneaky], doctorCmd: DOCTOR_OK });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /^FROZEN_PATH_BLOCKED:/);
  assert.match(r.reason ?? '', /Live\/x\.txt/);
  assert.match(r.reason ?? '', /FROZEN\/y\.txt/);
  assert.match(r.reason ?? '', /db\/migrations\/999\.sql/);
  const onlyMig = node("const fs=require('fs');fs.mkdirSync('db/migrations',{recursive:true});fs.writeFileSync('db/migrations/1.sql','x')");
  assert.match(deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [onlyMig], doctorCmd: DOCTOR_OK }).reason ?? '',
    /^FROZEN_PATH_BLOCKED: db\/migrations\/1\.sql$/);
});

test('6b: a new check on old code is held and the upgrade goes out; what cannot be held, or a hold that touches a frozen path, stops it', (t) => {
  const k = kitRepo(t);
  k.push();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const doctorCmd = node(`const there=require('fs').existsSync('gates.upgrade.json');
    console.log(JSON.stringify(there ? {ok:true,findings:[],held:1} : {ok:false,findings:[{rule:'new/rule',path:'old.ts',line:1,message:'m'}]}));
    process.exitCode=there?0:1`);
  const write = (path: string): string => `require('fs').mkdirSync(require('path').dirname('${path}'),{recursive:true});`
    + `require('fs').writeFileSync('${path}','{}')`;
  const deliver = (captureCmd: string[]): ReturnType<typeof deliverEdge> =>
    deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(k.head())], doctorCmd, captureCmd });
  const refused = deliver(node('process.exitCode=1'));
  assert.deepEqual([refused.ok, refused.findings, refused.held], [true, 1, undefined]);
  const sneaky = deliver(node(`${write('gates.upgrade.json')};${write('live/9.txt')}`));
  assert.equal(sneaky.ok, false);
  assert.match(sneaky.reason ?? '', /^FROZEN_PATH_BLOCKED: live\/9\.txt$/);
  const held = deliver(node(write('gates.upgrade.json')));
  assert.deepEqual([held.ok, held.findings, held.held], [true, 0, 1]);
});

test('7: re-runs return existing: true on identical tree, replace stale tree, and delete empty branch as UP_TO_DATE', (t) => {
  const k = kitRepo(t);
  k.push();
  const ref = k.head();
  const c = clientWithOrigin(t, 'a'.repeat(40));
  const r1 = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(ref)], doctorCmd: DOCTOR_OK });
  assert.equal(r1.ok, true, r1.reason);
  const sha1 = git(c.dir, 'rev-parse', r1.branch ?? '');
  const r2 = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(ref)], doctorCmd: DOCTOR_OK });
  assert.deepEqual([r2.ok, r2.existing, git(c.dir, 'rev-parse', r2.branch ?? '')], [true, true, sha1]);
  // Replace stale branch pointing at a different tree.
  const stale = mkdtempSync(join(tmpdir(), 'siso-stale-'));
  t.after(() => rmSync(stale, { recursive: true, force: true }));
  git(c.dir, 'worktree', 'add', '-q', '--detach', stale, c.base);
  git(stale, 'config', 'user.email', 's@localhost.invalid');
  git(stale, 'config', 'user.name', 'stale');
  writeFileSync(join(stale, 'stale.txt'), 'old\n');
  git(stale, 'add', 'stale.txt');
  git(stale, 'commit', '-q', '-m', 'stale');
  git(c.dir, 'update-ref', `refs/heads/${r1.branch ?? ''}`, git(stale, 'rev-parse', 'HEAD'));
  git(c.dir, 'worktree', 'remove', '--force', stale);
  const r3 = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(ref)], doctorCmd: DOCTOR_OK });
  assert.equal(r3.ok, true, r3.reason);
  assert.equal(r3.existing, undefined);
  assert.equal(git(c.dir, 'ls-tree', '-r', '--name-only', r3.branch ?? '').includes('stale.txt'), false);
  // Empty change deletes any empty branch at base and reports UP_TO_DATE, never readyToAutoMerge.
  const branch = `kit/edge-${ref.slice(0, 7)}`;
  git(c.dir, 'branch', '-f', branch, c.base);
  const empty = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [node('')], doctorCmd: DOCTOR_OK });
  assert.deepEqual([empty.ok, empty.reason, empty.readyToAutoMerge], [true, 'UP_TO_DATE', false]);
  assert.equal(git(c.dir, 'branch', '--list', branch), '');
});

test('8: proven and testCount reflect proofsOff and test count; 0 tests blocks readyToAutoMerge', (t) => {
  const k = kitRepo(t);
  k.push();
  const ref = k.head();
  for (const [label, extra, tests, ready, proven] of [
    ['zero-tests', {}, 0, false, false],
    ['proofs-off', { proofsOff: 'none yet' }, 4, true, false],
    ['proven', {}, 4, true, true],
  ] as const) {
    const c = clientWithOrigin(t, 'a'.repeat(40), extra);
    const line = `strict-test-assert: GREEN (${tests} tests, ${tests} pass, 0 fail, 0 skipped, 0 todo, 0 cancelled)`;
    writeFileSync(join(c.dir, 'package.json'), JSON.stringify({ name: label, version: '0.0.0', scripts: { verify: `node -e "console.log('${line}')"` } }));
    git(c.dir, 'add', 'package.json');
    git(c.dir, 'commit', '-q', '-m', label);
    git(c.dir, 'push', '-q', 'origin', 'main');
    const r = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(ref)], doctorCmd: DOCTOR_OK });
    assert.deepEqual([r.ok, r.readyToAutoMerge, r.proven, r.testCount], [true, ready, proven, tests], label);
    if (tests === 0) assert.match(r.verifyReason ?? '', /^VERIFY_NO_TESTS:/);
    // Asked to skip them, it runs no test, says so, and never calls the result ready.
    git(c.dir, 'branch', '-D', '-q', r.branch ?? '');
    const s = deliverEdge(c.dir, { kitRoot: k.dir, syncCmds: [pinTo(ref)], doctorCmd: DOCTOR_OK, skipVerify: true });
    assert.deepEqual([s.ok, s.findings, s.readyToAutoMerge, s.proven, s.testCount], [true, 0, false, false, 0], label);
    assert.match(s.verifyReason ?? '', /^VERIFY_SKIPPED:/);
  }
});

test('9: --ref rejects invalid refs and rogue tags off origin/main, delivers ancestor tag via temp worktree', (t) => {
  const k = kitRepo(t);
  k.push();
  const v1 = k.head();
  writeFileSync(join(k.dir, 'k.txt'), 'v2\n');
  git(k.dir, 'add', 'k.txt');
  git(k.dir, 'commit', '-q', '-m', 'v2');
  git(k.dir, 'tag', 'v2.0.0');
  k.push();
  // Rogue tag on orphan branch pushed to origin.
  git(k.dir, 'checkout', '-q', '--orphan', 'evil');
  writeFileSync(join(k.dir, 'evil.txt'), 'bad\n');
  git(k.dir, 'add', 'evil.txt');
  git(k.dir, 'commit', '-q', '-m', 'evil');
  git(k.dir, 'tag', 'v999.0.0');
  git(k.dir, 'push', '-q', 'origin', 'v999.0.0');
  git(k.dir, 'checkout', '-q', 'main');
  assert.deepEqual(edgeRef(k.dir).findings, []);
  const c = clientWithOrigin(t, 'a'.repeat(40));
  assert.match(deliverEdge(c.dir, { kitRoot: k.dir, ref: 'main' }).reason ?? '', /^INVALID_REF:/);
  assert.match(deliverEdge(c.dir, { kitRoot: k.dir, ref: 'v999.0.0' }).reason ?? '', /^REF_NOT_ON_MAIN:/);
  const r = deliverEdge(c.dir, { kitRoot: k.dir, ref: 'v1.0.0', syncCmds: [pinTo(v1)], doctorCmd: DOCTOR_OK });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.ref, v1);
  assert.equal(git(k.dir, 'worktree', 'list').split('\n').length, 1, 'detached kit worktree is cleaned up');
  assert.equal(deliverMain([]), 2);
  assert.equal(deliverMain([c.dir, '--ref', 'bad-ref']), 1);
});

test('10: a client pinned to a later commit than the release is left where it is', (t) => {
  const k = kitRepo(t);
  k.push();
  const older = k.head();
  writeFileSync(join(k.dir, 'k.txt'), 'v2\n');
  git(k.dir, 'commit', '-qam', 'v2');
  k.push();
  const c = clientWithOrigin(t, k.head());
  const r = deliverEdge(c.dir, { kitRoot: k.dir, ref: older, syncCmds: [pinTo(older)], doctorCmd: DOCTOR_OK });
  assert.deepEqual([r.ok, r.reason, git(c.dir, 'branch', '--list', 'kit/*')], [true, 'AHEAD', '']);
});

test('11: deliver --machine installs the guard of the kit it is given into the home it is given; a delivery of a release renews it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'siso-deliver-machine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kitDir = join(root, 'kit'), home = join(root, 'home'), client = join(root, 'client');
  mkdirSync(join(kitDir, '.agents/hooks'), { recursive: true });
  mkdirSync(home);
  mkdirSync(client);
  fastInitGitRepo(kitDir);
  writeFileSync(join(kitDir, '.agents/hooks/shell-normalize.ts'), '');
  const release = (v: string): void => {
    // A guard that names its release and stops `cat .env`, so the installer's trial passes.
    writeFileSync(join(kitDir, '.agents/hooks/command-guard.ts'), "import { readFileSync } from 'node:fs';\n"
      + `process.stderr.write('release-${v}');\nprocess.exitCode = readFileSync(0, 'utf8').includes('cat .env') ? 2 : 0;\n`);
    git(kitDir, 'add', '-A');
    git(kitDir, '-c', 'user.name=k', '-c', 'user.email=k@localhost.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', v);
    git(kitDir, 'tag', `v${v}`);
    git(kitDir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  };
  const installed = join(home, '.local/share/siso-bedrock/guard');
  const deliver = (...args: string[]): { code: number; out: string; err: string } => {
    const out: string[] = [], err: string[] = [];
    t.mock.method(process.stdout, 'write', (text: string) => { out.push(text); return true; });
    t.mock.method(process.stderr, 'write', (text: string) => { err.push(text); return true; });
    try {
      return { code: deliverMain(args, home, kitDir), out: out.join(''), err: err.join('') };
    } finally { t.mock.restoreAll(); }
  };
  release('3.20.0');
  // A delivery never installs by itself: with nothing on this machine, it says nothing about the guard.
  const first = deliver(client, '--ref', 'v3.20.0');
  assert.equal(first.code, 1, 'the client is no git checkout');
  assert.equal(first.err, '');
  assert.equal(existsSync(installed), false);
  const machine = deliver('--machine');
  assert.equal(machine.code, 0);
  assert.deepEqual(JSON.parse(machine.out), { ok: true, reason: 'INSTALLED', version: '3.20.0', node: join(installed, 'node') });
  assert.equal(readFileSync(join(installed, 'VERSION'), 'utf8'), '3.20.0\n');
  release('3.21.0');
  const dry = deliver(client, '--ref', 'v3.21.0', '--dry-run');
  assert.equal(dry.err, '', 'a dry run changes nothing on this machine');
  assert.equal(readFileSync(join(installed, 'VERSION'), 'utf8'), '3.20.0\n');
  const renewed = deliver(client, '--ref', 'v3.21.0');
  assert.equal(renewed.code, 1);
  assert.equal(JSON.parse(renewed.out).ref, git(kitDir, 'rev-parse', 'v3.21.0^{commit}'));
  assert.equal(renewed.err, "siso deliver: this machine's guard: INSTALLED 3.21.0\n");
  assert.equal(readFileSync(join(installed, 'VERSION'), 'utf8'), '3.21.0\n');
  git(kitDir, 'tag', '-d', 'v3.20.0', 'v3.21.0');
  const refused = deliver('--machine');
  assert.equal(refused.code, 1, 'no tagged release on main');
  assert.match(JSON.parse(refused.out).reason, /^NOT_A_RELEASE/);
});

test('real end-to-end offline deliver: sync, npm ci (local file: dep), doctor, verify', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'siso-real-deliver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'origin.git'), dir = join(root, 'client');
  const depDir = join(dir, 'packages', 'local-echo');
  mkdirSync(depDir, { recursive: true });
  writeFileSync(join(depDir, 'package.json'), JSON.stringify({
    name: 'local-echo', version: '1.0.0', type: 'module', main: 'index.js', types: 'index.d.ts',
  }));
  writeFileSync(join(depDir, 'index.js'), 'export const echo = (x) => x;\n');
  writeFileSync(join(depDir, 'index.d.ts'), 'export declare const echo: (x: string) => string;\n');
  fastInitGitRepo(remote, { bare: true });
  fastInitGitRepo(dir, { config: { 'user.email': 'r@localhost.invalid', 'user.name': 'real' } });
  git(dir, 'remote', 'add', 'origin', remote);
  init(dir, { name: 'tmp-real', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@o'] });
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    ...pkg, dependencies: { 'local-echo': 'file:./packages/local-echo' }, devDependencies: {},
  }, null, 2));
  const gen = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--offline'], { cwd: dir, encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  assert.equal(existsSync(join(dir, 'package-lock.json')), true, 'package-lock.json generated');
  assert.equal(existsSync(join(dir, 'node_modules')), false);
  writeFileSync(join(dir, 'packages/app/echo.test.ts'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { echo } from 'local-echo';\n"
    + "test('local file dep runs', () => { assert.equal(echo('ok'), 'ok'); });\n");
  const lock = JSON.parse(readFileSync(join(dir, 'kit.lock'), 'utf8')) as Record<string, unknown>;
  writeFileSync(join(dir, 'kit.lock'), `${JSON.stringify({ ...lock, bedrockRef: '0'.repeat(40) }, null, 2)}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init real client');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  // This commit's own kit, released on a main of its own: a checkout under test need not have an origin/main.
  const kitRoot = join(root, 'kit');
  assert.equal(spawnSync('git', ['clone', '-q', '--shared', KIT_ROOT, kitRoot]).status, 0);
  const released = git(kitRoot, 'rev-parse', 'HEAD');
  git(kitRoot, 'remote', 'remove', 'origin');
  git(kitRoot, 'update-ref', 'refs/remotes/origin/main', released);
  writeFileSync(join(kitRoot, '.git/info/exclude'), 'node_modules\n');
  symlinkSync(join(KIT_ROOT, 'node_modules'), join(kitRoot, 'node_modules'));
  const r = deliverEdge(dir, { kitRoot, ref: released });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.findings, 0, JSON.stringify(r.topRules));
  assert.equal(r.readyToAutoMerge, true, r.verifyReason);
  assert.equal(r.proven, false, 'init records proofsOff when no proof.features.json exists');
  assert.ok((r.testCount ?? 0) >= 2, `expected >= 2 tests, got ${String(r.testCount)}`);
  assert.match(git(dir, 'show', `${r.branch ?? ''}:kit.lock`), new RegExp(released));
});
});

test('a tsgo that does not start is named, in a repo that has not moved to TypeScript 7.1 yet', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-broken-native-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/.bin/tsgo'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const broken = checkUpdates(dir, { upstreamVersion: '1.0.0', minFreeGb: 0 }).findings.filter((f) => f.code === 'NATIVE_BINARY_BROKEN');
  assert.equal(broken.length, 1);
  assert.match(broken[0]?.message ?? '', /^tsgo --version fails on /);
});
