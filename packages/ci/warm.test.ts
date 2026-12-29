// Catches: sibling git worktrees of one clone computing separate warm cache dirs and cold-building tsgo/compile caches.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { livePool, warmDir } from './warm.ts';

const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env['PATH'],
  HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  LC_ALL: 'C',
};

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync(
    'git',
    ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@localhost.invalid', ...args],
    { encoding: 'utf8', env: GIT_ENV, timeout: 15_000 },
  );
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

test('sibling worktrees of one clone share one warmDir; unrelated repos and non-git dirs stay distinct', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'siso-warm-wt-')));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });

  const mainRepo = join(root, 'main');
  const worktree = join(root, 'lane-wt');
  const linkedWt = join(root, 'lane-link');
  const otherRepo = join(root, 'other');
  const plainDir = join(root, 'plain');
  const cache = join(root, 'cache');

  git(root, 'init', '-q', '-b', 'main', mainRepo);
  git(mainRepo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(mainRepo, 'worktree', 'add', '-q', '--detach', worktree);
  symlinkSync(worktree, linkedWt);

  git(root, 'init', '-q', '-b', 'main', otherRepo);
  git(otherRepo, 'commit', '-q', '--allow-empty', '-m', 'init');
  mkdirSync(plainDir, { recursive: true });

  const mainWarm = warmDir(mainRepo, cache);
  const wtWarm = warmDir(worktree, cache);
  const linkWarm = warmDir(linkedWt, cache);
  const otherWarm = warmDir(otherRepo, cache);
  const plainWarm = warmDir(plainDir, cache);

  assert.match(mainWarm, /siso-ci[\\/]warm[\\/][0-9a-f]{64}$/);
  assert.equal(wtWarm, mainWarm, 'sibling worktree must share warmDir with main clone');
  assert.equal(linkWarm, mainWarm, 'symlinked worktree must share warmDir with main clone');
  assert.notEqual(otherWarm, mainWarm, 'unrelated git repo must get a distinct warmDir');
  assert.match(plainWarm, /siso-ci[\\/]warm[\\/][0-9a-f]{64}$/);
  assert.notEqual(plainWarm, mainWarm, 'non-git directory falls back to realpath and stays distinct');
  assert.equal(warmDir(plainDir, cache), plainWarm, 'non-git fallback is deterministic');

  // Ambient GIT_DIR in process.env must not hijack warmDir(repo).
  const prevGitDir = process.env['GIT_DIR'];
  process.env['GIT_DIR'] = join(otherRepo, '.git');
  t.after(() => {
    if (prevGitDir === undefined) delete process.env['GIT_DIR'];
    else process.env['GIT_DIR'] = prevGitDir;
  });
  assert.equal(warmDir(mainRepo, cache), mainWarm, 'ambient GIT_DIR must not override target repo identity');
});

test('livePool keeps a pool whose holder pid returns EPERM (alive under another uid)', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-warm-eperm-')));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const sock = join(dir, 'pool.sock');
  writeFileSync(sock, '');
  writeFileSync(join(dir, 'pool.json'), JSON.stringify({ socket: sock, snapshotKey: 'snap-1', pid: 1 }));
  const origKill = process.kill;
  process.kill = ((pid: number, sig?: string | number) => {
    if (pid === 1 && sig === 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return origKill.call(process, pid, sig as never);
  }) as typeof process.kill;
  t.after(() => { process.kill = origKill; });
  assert.deepEqual(livePool(dir), { socket: sock, snapshotKey: 'snap-1', pid: 1 });
});
