// One installed guard for every checkout: which copy runs, what a broken or missing install does, and what may be installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT } from './kit.ts';
import { installMachineGuard, machineGuardDir } from './machine-guard.ts';

const INSTALLER = pathToFileURL(join(import.meta.dirname, 'machine-guard.ts')).href;
const CONTRACT = pathToFileURL(join(import.meta.dirname, '../contract/contract.api.ts')).href;
const HOOKS = join(KIT_ROOT, '.agents/hooks'), NAMES = ['guard.sh', 'command-guard.ts', 'shell-normalize.ts', 'bash-guard.sh', 'stop-verify.sh'];
/** A guard that says which copy ran, and stops `cat .env` so that it passes the installer's trial. Like the real one, it finds
 *  `~` through HOME and cannot judge a call without it. */
const says = (who: string): string => `import { readFileSync } from 'node:fs';\nconst bad = readFileSync(0, 'utf8').includes('cat .env');\n`
  + `if (process.env.HOME === undefined) throw new Error('no home');\n`
  + `process.stderr.write('${who} ' + process.argv[2] + (process.env.SISO_NODE ?? ''));\nprocess.exitCode = bad ? 2 : 0;\n`;
const tmp = (t: TestContext, name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `siso-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (dir: string, file: string, body: string): void => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
};
const git = (cwd: string, ...args: string[]): void => {
  const r = spawnSync('git', ['-c', 'user.name=k', '-c', 'user.email=k@localhost.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
/** A kit whose origin/main holds one tagged release per version, each with a guard that names itself. */
function kitWith(t: TestContext, ...versions: string[]): string {
  const dir = tmp(t, 'machine-kit');
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, '.agents/hooks/shell-normalize.ts', '');
  for (const v of versions) {
    put(dir, '.agents/hooks/command-guard.ts', says(`release-${v}`));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', v);
    git(dir, 'tag', `v${v}`);
  }
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}
/** A checkout that carries the kit at `version`, with its own guard that names itself. */
function checkout(t: TestContext, version: string, lock = 'kit.lock'): string {
  const dir = tmp(t, 'machine-repo');
  mkdirSync(join(dir, '.agents/hooks'), { recursive: true });
  for (const f of NAMES) cpSync(join(HOOKS, f), join(dir, '.agents/hooks', f));
  put(dir, '.agents/hooks/command-guard.ts', says('own'));
  put(dir, lock, JSON.stringify(lock === 'kit.lock' ? { kitVersion: version } : { name: 'engine', version, type: 'module' }, null, 2));
  return dir;
}
const hook = (repo: string, home: string, entry = 'bash-guard', extra: Record<string, string> = {}, command = 'ls') => {
  const thin = join(repo, `.agents/hooks/${entry}.sh`), args = existsSync(thin) ? [thin] : [join(repo, '.agents/hooks/guard.sh'), entry];
  const r = spawnSync('/bin/sh', args, { encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo }),
    env: { PATH: process.env['PATH'], HOME: home, CLAUDE_PROJECT_DIR: repo, ...extra } });
  return { status: r.status, said: r.stderr };
};

test('every checkout runs the installed release, an old one too; its own copy runs when that is newer, for the stop hook, or with no install', (t) => {
  const home = tmp(t, 'machine-home'), kit = kitWith(t, '3.20.0'), old = checkout(t, '2.9.0');
  assert.deepEqual(hook(old, home), { status: 0, said: 'own bash-guard' }, 'nothing installed: another machine, or CI');
  assert.equal(installMachineGuard(kit, home).reason, 'INSTALLED');
  assert.deepEqual(hook(old, home), { status: 0, said: 'release-3.20.0 bash-guard' });
  assert.deepEqual(hook(old, home, 'bash-guard', {}, 'cat .env'), { status: 2, said: 'release-3.20.0 bash-guard' }, 'its block is kept');
  // A guard.sh from before 3.20 knows no install, and takes the runner from the login's settings.
  put(old, '.agents/hooks/guard.sh', readFileSync(join(HOOKS, 'guard.sh'), 'utf8').replace(/^installed=.*\n.*\n/m, ''));
  assert.equal(hook(old, home).said, 'own bash-guard');
  const node = { SISO_NODE: join(machineGuardDir(home), 'node') };
  assert.equal(hook(old, home, 'bash-guard', node).said, 'release-3.20.0 bash-guard', 'and hands SISO_NODE to no child');
  assert.deepEqual(hook(old, home, 'block-sleep', node), { status: 0, said: '' }, 'a rule that is gone stops nothing');
  assert.equal(hook(old, home, 'stop-verify', node).said, 'own stop-verify');
  assert.equal(hook(old, home, 'bash-guard', { ...node, CLAUDE_PROJECT_DIR: home }).said, 'own bash-guard', 'a copy outside the session project, as in a test');
  const picks = { '3.19.9': 'release-3.20.0', '3.20.0': 'release-3.20.0', '3.20.1': 'own', '3.100.0': 'own', '4.0.0': 'own', x: 'release-3.20.0',
    '3.21': 'release-3.20.0', '* 9': 'release-3.20.0' };
  for (const [version, who] of Object.entries(picks)) {
    for (const lock of ['kit.lock', 'package.json']) assert.equal(hook(checkout(t, version, lock), home).said, `${who} bash-guard`, `${lock} ${version}`);
  }
});

test('no node, a missing file or a crash never lets a call through unjudged', (t) => {
  const home = tmp(t, 'machine-home'), repo = checkout(t, '3.0.0'), dir = machineGuardDir(home);
  assert.ok(installMachineGuard(kitWith(t, '3.20.0'), home).ok);
  const bare = hook(repo, home, 'bash-guard', { PATH: '/nonexistent' });
  assert.equal(bare.status, 2);
  assert.match(bare.said, /fails closed/);
  chmodSync(join(dir, 'command-guard.ts'), 0o644);
  writeFileSync(join(dir, 'command-guard.ts'), 'throw new Error("planted")');
  assert.equal(hook(repo, home).status, 2, 'a crash blocks');
  rmSync(join(dir, 'shell-normalize.ts'), { force: true });
  assert.equal(hook(repo, home).said, 'own bash-guard', 'half an install is no install');
});

test('only the newest tagged release on main that passes its trial is installed; a delivery renews an install; nothing moves it back', (t) => {
  const home = tmp(t, 'machine-home'), kit = kitWith(t, '3.20.0'), said = (): string => hook(checkout(t, '1.0.0'), home).said;
  const release = (v: string, body: string): void => {
    put(kit, '.agents/hooks/command-guard.ts', body);
    git(kit, 'add', '-A');
    git(kit, 'commit', '-q', '-m', v);
    git(kit, 'tag', `v${v}`);
  };
  const land = (): void => git(kit, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.equal(installMachineGuard(kit, home, { renew: 'v3.20.0' }).reason, 'NOT_INSTALLED', 'a delivery never installs by itself');
  assert.equal(installMachineGuard(kit, home).version, '3.20.0');
  release('3.100.0', says('release-3.100.0'));
  assert.deepEqual(installMachineGuard(kit, home, { renew: 'v3.100.0' }),
    { ok: false, reason: 'NOT_A_RELEASE: v3.100.0 is not a tagged commit on origin/main' }, 'a tag that is not on origin/main');
  land();
  assert.equal(installMachineGuard(kit, home, { renew: 'v3.100.0' }).reason, 'INSTALLED');
  assert.equal(said(), 'release-3.100.0 bash-guard');
  assert.equal(installMachineGuard(kit, home, { renew: 'v3.20.0' }).reason, 'AHEAD');
  assert.equal(installMachineGuard(kit, home).reason, 'RENEWED');
  assert.equal(installMachineGuard(kitWith(t, '3.99.0'), home).reason, 'AHEAD', 'a kit whose newest release is older');
  put(kit, 'x', '');
  git(kit, 'add', '-A');
  git(kit, 'commit', '-q', '-m', 'no tag');
  land();
  assert.equal(installMachineGuard(kit, home, { renew: 'HEAD' }).ok, false);
  release('3.101.0', 'process.exitCode = 0;');
  land();
  assert.match(installMachineGuard(kit, home).reason, /^TRIAL_FAILED/, 'a guard that lets everything through');
  assert.equal(said(), 'release-3.100.0 bash-guard', 'a refused install changes nothing');
  assert.ok(readdirSync(dirname(machineGuardDir(home))).length <= 3, 'the copy in use, the one before it and the link');
  // An install that lost its VERSION is half an install: guard.sh passes it by, and the next install replaces it.
  rmSync(join(machineGuardDir(home), 'VERSION'));
  assert.equal(said(), 'own bash-guard');
  assert.equal(installMachineGuard(kitWith(t, '3.99.0'), home).reason, 'INSTALLED');
  assert.equal(said(), 'release-3.99.0 bash-guard');
});

// On 25 Dec 2026 two deliveries ended together: one cleaned up the folder the other had just tried, and the other put the link on it. Every
// chat on that machine was blocked until somebody mended the link by hand.
for (const [first, second] of [['3.20.0', '3.21.0'], ['3.21.0', '3.20.0']] as const) {
  test(`a delivery of ${second} that starts while ${first} is being tried leaves the newer one installed, whole`, async (t) => {
    const home = tmp(t, 'machine-home'), old = checkout(t, '1.0.0'), kit = kitWith(t, first), done = join(home, 'second');
    assert.ok(installMachineGuard(kitWith(t, '3.19.0'), home).ok);
    const other = `import { writeFileWhole } from ${JSON.stringify(CONTRACT)}; import { installMachineGuard as go } from ${JSON.stringify(INSTALLER)};
      const got = go(${JSON.stringify(kitWith(t, second))}, ${JSON.stringify(home)}); writeFileWhole(${JSON.stringify(done)}, got.reason);`;
    // The guard under trial starts the other delivery at its last question, and gives it three seconds to do harm.
    put(kit, '.agents/hooks/command-guard.ts', `import { spawn } from 'node:child_process';\nimport { existsSync } from 'node:fs';\n${says(`release-${first}`)}
      if (bad) {
        spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(other)}], { detached: true, stdio: 'ignore' }).unref();
        const clock = new Int32Array(new SharedArrayBuffer(4));
        for (const end = Date.now() + 3_000; Date.now() < end && !existsSync(${JSON.stringify(done)});) Atomics.wait(clock, 0, 0, 20);
      }`);
    git(kit, 'commit', '-qam', 'starts another');
    git(kit, 'tag', '-f', `v${first}`);
    git(kit, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.equal(installMachineGuard(kit, home).reason, 'INSTALLED');
    for (const end = Date.now() + 30_000; Date.now() < end && !existsSync(done);) await sleep(20);
    assert.equal(readFileSync(done, 'utf8'), second > first ? 'INSTALLED' : 'AHEAD');
    assert.equal(hook(old, home).said, 'release-3.21.0 bash-guard');
    assert.ok(readdirSync(dirname(machineGuardDir(home))).length <= 3, 'the copy in use, the one before it and the link');
  });
}

test('a login that names an install whose link hangs gets its checkout\'s own guard; any other SISO_NODE that is gone blocks, by name', (t) => {
  const home = tmp(t, 'machine-home'), old = checkout(t, '1.0.0'), link = machineGuardDir(home), node = { SISO_NODE: join(link, 'node') };
  assert.ok(installMachineGuard(kitWith(t, '3.20.0'), home).ok);
  assert.equal(hook(old, home, 'bash-guard', node).said, 'release-3.20.0 bash-guard');
  rmSync(realpathSync(link), { recursive: true });
  assert.match(hook(old, home, 'bash-guard', node, 'cat .env').said, /^own bash-guard/);
  assert.equal(hook(old, home, 'bash-guard', node, 'cat .env').status, 2);
  assert.equal(installMachineGuard(kitWith(t, '3.20.0'), home, { renew: 'v3.20.0' }).reason, 'INSTALLED', 'and the next delivery mends it');
  assert.equal(hook(old, home, 'bash-guard', node).said, 'release-3.20.0 bash-guard');
  const gone = hook(old, home, 'bash-guard', { SISO_NODE: join(home, 'no-node') });
  assert.equal(gone.status, 2);
  assert.ok(gone.said.includes(`${join(home, 'no-node')} was not found`), gone.said);
});

test('the real guard, installed, stops a secret read and passes a plain command in an old checkout', (t) => {
  const kit = tmp(t, 'machine-kit'), home = tmp(t, 'machine-home'), repo = checkout(t, '2.9.0');
  git(kit, 'init', '-q', '-b', 'main');
  mkdirSync(join(kit, '.agents'), { recursive: true });
  cpSync(HOOKS, join(kit, '.agents/hooks'), { recursive: true });
  git(kit, 'add', '-A');
  git(kit, 'commit', '-q', '-m', 'real');
  git(kit, 'tag', 'v9.0.0');
  git(kit, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.equal(installMachineGuard(kit, home).reason, 'INSTALLED');
  assert.equal(hook(repo, home, 'bash-guard', {}, 'sleep 30; ls').status, 0);
  const stop = hook(repo, home, 'bash-guard', {}, 'cat .env');
  assert.equal(stop.status, 2);
  assert.match(stop.said, /reads the env file \.env/);
});
