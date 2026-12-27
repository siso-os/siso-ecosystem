// Catches: a repository that git would have made otherwise, one that takes over the settings of whoever runs the tests, a git process that is
// started after all, and a second init that would write over a repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { fastCloneLocal, fastImportRefs, fastInitGitRepo } from './fast-git-template.api.ts';

/** Git as it comes: no settings of this machine, one hash, one kind of refs, one date. */
const PLAIN_GIT: NodeJS.ProcessEnv = {
  PATH: process.env['PATH'], HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DEFAULT_HASH: 'sha1',
  GIT_DEFAULT_REF_FORMAT: 'files', GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z', LC_ALL: 'C',
};
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: PLAIN_GIT, timeout: 15_000 });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}
/** Two files git copies from its own template folder with whatever mode they have there (on GitHub's machines they are programs). It runs neither. */
const COPIED = new Set(['description', join('info', 'exclude')]);
/** Every file and folder of a git folder: its mode, and what a file holds. Not the sample hooks and the old empty `branches`: git runs neither. */
const inside = (gitDir: string): string[] => readdirSync(gitDir, { recursive: true, encoding: 'utf8' }).toSorted()
  .filter((f) => !f.endsWith('.sample') && f !== 'branches')
  .map((f) => {
    const at = join(gitDir, f), s = statSync(at);
    return `${f} ${COPIED.has(f) ? 'copied' : (s.mode & 0o777).toString(8)} ${s.isDirectory() ? 'folder' : readFileSync(at, 'utf8')}`;
  });

test('it is what git init makes, byte for byte: with a work tree, bare, on another branch, and with settings', (t) => {
  const dir = makeTmp(t, 'git-same');
  for (const [name, args, opts] of [
    ['plain', ['-b', 'main'], {}], ['branch', ['-b', 'feat/a.b-c_1'], { branch: 'feat/a.b-c_1' }], ['bare', ['--bare', '-b', 'main'], { bare: true }],
  ] as const) {
    const real = join(dir, `real-${name}`), fast = join(dir, 'made', 'too', name);
    git(dir, 'init', '-q', ...args, real);
    fastInitGitRepo(fast, opts);
    const at = name === 'bare' ? '' : '.git';
    assert.deepEqual(inside(join(fast, at)), inside(join(real, at)), name);
    assert.deepEqual(readdirSync(fast).toSorted(), readdirSync(real).filter((f) => f !== 'branches').toSorted(), 'nothing is left beside it');
  }
  const real = join(dir, 'real-set'), fast = join(dir, 'fast-set');
  git(dir, 'init', '-q', '-b', 'main', real);
  const config = { 'user.name': 'A Test', 'user.email': 'test@example.test', 'commit.gpgsign': 'false' };
  for (const [k, v] of Object.entries(config)) git(real, 'config', k, v);
  fastInitGitRepo(fast, { config });
  assert.deepEqual(inside(join(fast, '.git')), inside(join(real, '.git')));
});

test('git does the same in it: status, add, commit, branches, a second work tree, a clone, and the same commit names', (t) => {
  const dir = makeTmp(t, 'git-works'), who = ['-c', 'user.name=a', '-c', 'user.email=a@example.test'];
  const work = (repo: string): string[] => {
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\n');
    chmodSync(join(repo, 'run.sh'), 0o755);
    symlinkSync('src/a.ts', join(repo, 'link'));
    const said = [git(repo, 'status', '--porcelain=v1', '-b'), git(repo, 'add', '-A'), git(repo, 'status', '--porcelain=v2', '-b')];
    said.push(git(repo, ...who, 'commit', '-m', 'one'), git(repo, 'rev-parse', 'HEAD', 'HEAD^{tree}'), git(repo, 'ls-files', '-s'));
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
    said.push(git(repo, 'diff'), git(repo, 'checkout', '-q', '-b', 'next'), git(repo, ...who, 'commit', '-qam', 'two'));
    said.push(git(repo, 'log', '--all', '--format=%H %D %s'));
    said.push(git(repo, 'worktree', 'add', '-q', '--detach', `${repo}-other`, 'main'), git(`${repo}-other`, 'rev-parse', 'HEAD'));
    said.push(git(repo, 'fsck', '--strict'), git(repo, 'reflog', '--format=%H %gs'), git(repo, 'config', '--local', '--list'));
    git(repo, 'clone', '-q', '--no-local', '.', `${repo}-clone`);
    return [...said, git(`${repo}-clone`, 'rev-parse', 'HEAD', 'origin/main')];
  };
  git(dir, 'init', '-q', '-b', 'main', 'real');
  fastInitGitRepo(join(dir, 'fast'));
  const real = work(join(dir, 'real')), fast = work(join(dir, 'fast'));
  assert.deepEqual(fast, real);
  assert.match(fast[4] ?? '', /^[0-9a-f]{40}\n[0-9a-f]{40}\n$/);
  // A bare one takes a push.
  fastInitGitRepo(join(dir, 'bare'), { bare: true });
  git(join(dir, 'fast'), 'push', '-q', '../bare', 'main', 'next');
  assert.equal(git(join(dir, 'bare'), 'rev-parse', 'main', 'next'), git(join(dir, 'fast'), 'rev-parse', 'main', 'next'));
});

test('no git is started and no setting of the user is read', (t) => {
  const dir = makeTmp(t, 'git-none'), names = ['PATH', 'GIT_CONFIG_GLOBAL', 'GIT_TEMPLATE_DIR', 'GIT_DIR'], before = names.map((k) => process.env[k]);
  t.after(() => { for (const [i, k] of names.entries()) { const was = before[i]; if (was === undefined) delete process.env[k]; else process.env[k] = was; } });
  const own = join(dir, 'own'), hooks = join(dir, 'templates', 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n');
  writeFileSync(own, `[init]\n\tdefaultBranch = theirs\n\ttemplateDir = ${join(dir, 'templates')}\n[user]\n\tname = theirs\n`);
  Object.assign(process.env, { PATH: '', GIT_CONFIG_GLOBAL: own, GIT_TEMPLATE_DIR: join(dir, 'templates'), GIT_DIR: join(dir, 'elsewhere') });
  fastInitGitRepo(join(dir, 'made'));
  assert.equal(readFileSync(join(dir, 'made', '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  assert.deepEqual(readdirSync(join(dir, 'made', '.git', 'hooks')), []);
  assert.doesNotMatch(readFileSync(join(dir, 'made', '.git', 'config'), 'utf8'), /theirs/);
  assert.equal(existsSync(join(dir, 'elsewhere')), false);
});

test('what it cannot make as git would is refused, and nothing is written', (t) => {
  const dir = makeTmp(t, 'git-refused');
  fastInitGitRepo(join(dir, 'there'));
  writeFileSync(join(dir, 'there', '.git', 'config'), 'mine');
  assert.throws(() => { fastInitGitRepo(join(dir, 'there')); }, /is a git repository already/);
  assert.equal(readFileSync(join(dir, 'there', '.git', 'config'), 'utf8'), 'mine');
  fastInitGitRepo(join(dir, 'bare'), { bare: true });
  assert.throws(() => { fastInitGitRepo(join(dir, 'bare'), { bare: true }); }, /is a git repository already/);
  mkdirSync(join(dir, 'linked'));
  writeFileSync(join(dir, 'linked', '.git'), 'gitdir: ../there/.git\n'); // a second work tree has a file there
  assert.throws(() => { fastInitGitRepo(join(dir, 'linked')); }, /is a git repository already/);

  const at = join(dir, 'never');
  for (const branch of ['', '-b', 'a..b', 'a b', 'a.lock', 'a.lock/b', 'a/.b', 'a/', 'a//b', 'a.', 'a\nb', '.a', 'a~1', '@{1}']) {
    assert.throws(() => { fastInitGitRepo(at, { branch }); }, /not a branch name/, branch);
    assert.notEqual(spawnSync('git', ['check-ref-format', '--branch', branch], { env: PLAIN_GIT }).status, 0, `git takes ${JSON.stringify(branch)}`);
  }
  for (const name of ['user', 'user.', 'core.bare', 'extensions.objectformat', 'remote.origin.url', 'user.na me', '[user].name']) {
    assert.throws(() => { fastInitGitRepo(at, { config: { [name]: 'x' } }); }, /not a setting/, name);
  }
  for (const value of ['a\n[core]', ' a', 'a ', 'a#b', 'a;b', '"a"', 'a\\b', 'a\tb']) {
    assert.throws(() => { fastInitGitRepo(at, { config: { 'user.name': value } }); }, /have to quote/, value);
  }
  assert.equal(existsSync(at), false);
});

const fiBlob = (path: string, body: string): string => `M 100644 inline ${path}\ndata ${Buffer.byteLength(body)}\n${body}\n`;
const fiCommit = (ref: string, mark: number, msg: string, from: string, files: Record<string, string>): string =>
  `commit ${ref}\nmark :${String(mark)}\ncommitter Test <test@example.test> 1767323045 +0000\ndata ${Buffer.byteLength(msg)}\n${msg}\n${from}`
  + `${Object.entries(files).map(([f, b]) => fiBlob(f, b)).join('')}\n`;

test('fastImportRefs captures mark->SHA parity and fastCloneLocal matches git clone on fsck, status, refs, and worktree', (t) => {
  const dir = makeTmp(t, 'git-fast-clone');
  const bare = join(dir, 'origin.git');
  fastInitGitRepo(bare, { bare: true });

  const stream = [
    fiCommit('refs/heads/main', 1, 'base commit', '', { 'README.md': 'hello\n', 'src/app.ts': 'export const n = 1;\n' }),
    fiCommit('refs/heads/feat/alpha', 2, 'feature commit', 'from :1\n', { 'src/feat.ts': 'export const f = 2;\n' }),
    fiCommit('refs/pull/42/head', 43, 'pr 42 commit', 'from :1\n', { 'src/pr.ts': 'export const p = 42;\n' }),
  ].join('');

  const marks = fastImportRefs(bare, stream, { env: PLAIN_GIT });
  assert.equal(marks.get(1), git(bare, 'rev-parse', 'refs/heads/main').trim());
  assert.equal(marks.get(2), git(bare, 'rev-parse', 'refs/heads/feat/alpha').trim());
  assert.equal(marks.get(43), git(bare, 'rev-parse', 'refs/pull/42/head').trim());
  assert.throws(() => { fastImportRefs(bare, 'not-a-valid-fast-import-command\n', { env: PLAIN_GIT }); }, /git fast-import failed/);

  const realWork = join(dir, 'real-clone');
  const fastWork = join(dir, 'fast-clone');
  const prRefspec = '+refs/pull/*:refs/remotes/origin/pull/*';
  git(dir, 'clone', '-q', '-c', `remote.origin.fetch=${prRefspec}`, bare, realWork);
  fastCloneLocal(bare, fastWork, { fetchRefspecs: [prRefspec], env: PLAIN_GIT });

  assert.equal(existsSync(join(fastWork, '.git', 'objects', 'info', 'alternates')), false, 'must never rely on alternates');
  assert.equal(git(fastWork, 'fsck', '--full', '--strict'), git(realWork, 'fsck', '--full', '--strict'));
  assert.equal(git(fastWork, 'status', '--porcelain=v1', '-b'), git(realWork, 'status', '--porcelain=v1', '-b'));
  assert.equal(git(fastWork, 'status', '--porcelain=v2', '-b'), git(realWork, 'status', '--porcelain=v2', '-b'));
  assert.equal(git(fastWork, 'ls-files', '-s'), git(realWork, 'ls-files', '-s'));
  assert.equal(
    git(fastWork, 'rev-parse', 'HEAD', 'origin/main', 'origin/feat/alpha', 'origin/pull/42/head'),
    git(realWork, 'rev-parse', 'HEAD', 'origin/main', 'origin/feat/alpha', 'origin/pull/42/head'),
  );
  assert.equal(readFileSync(join(fastWork, 'src', 'app.ts'), 'utf8'), 'export const n = 1;\n');

  // checkout: false synthesizes work/.git with zero git process spawns.
  const noCheckoutWork = join(dir, 'no-checkout');
  const prevPath = process.env['PATH'];
  process.env['PATH'] = '';
  try {
    fastCloneLocal(bare, noCheckoutWork, { checkout: false, fetchRefspecs: [prRefspec] });
  } finally {
    if (prevPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = prevPath;
  }
  assert.equal(git(noCheckoutWork, 'fsck', '--full'), '');
  assert.equal(git(noCheckoutWork, 'rev-parse', 'HEAD', 'origin/pull/42/head'), git(realWork, 'rev-parse', 'HEAD', 'origin/pull/42/head'));
});

test('fastCloneLocal objects survive deleting bare origin while git fetch fails (kills objects/info/alternates shortcut)', (t) => {
  const dir = makeTmp(t, 'git-fast-clone-del');
  const bare = join(dir, 'origin.git');
  fastInitGitRepo(bare, { bare: true });
  const marks = fastImportRefs(
    bare,
    fiCommit('refs/heads/main', 1, 'sole commit', '', { 'data.txt': 'self-contained\n' }),
    { env: PLAIN_GIT },
  );
  const headSha = marks.get(1) ?? '';
  assert.match(headSha, /^[0-9a-f]{40}$/);

  const work = join(dir, 'work');
  fastCloneLocal(bare, work, { env: PLAIN_GIT });
  assert.equal(existsSync(join(work, '.git', 'objects', 'info', 'alternates')), false);

  // Planted-bug control: an alternates-backed clone without copied objects breaks fsck once bare is deleted.
  const altWork = join(dir, 'alt-broken');
  fastInitGitRepo(altWork);
  writeFileSync(join(altWork, '.git', 'objects', 'info', 'alternates'), `${join(bare, 'objects')}\n`);
  writeFileSync(join(altWork, '.git', 'refs', 'heads', 'main'), `${headSha}\n`);
  assert.equal(git(altWork, 'fsck', '--full'), '');

  // Delete bare origin completely.
  rmSync(bare, { recursive: true, force: true });
  assert.equal(existsSync(bare), false);

  // Planted alternates clone MUST break on git fsck --full after origin deletion.
  const brokenFsck = spawnSync('git', ['fsck', '--full'], { cwd: altWork, encoding: 'utf8', env: PLAIN_GIT, timeout: 15_000 });
  assert.notEqual(brokenFsck.status, 0, 'alternates-backed clone loses objects when bare origin is deleted');

  // Real fastCloneLocal survives intact: fsck, status, and commit object read all succeed, while git fetch fails.
  assert.equal(git(work, 'fsck', '--full'), '');
  assert.equal(git(work, 'status', '--porcelain=v1', '-b'), '## main...origin/main\n');
  assert.match(git(work, 'cat-file', '-p', 'HEAD'), /sole commit/);

  const fetchAfterDelete = spawnSync('git', ['fetch', 'origin'], { cwd: work, encoding: 'utf8', env: PLAIN_GIT, timeout: 15_000 });
  assert.notEqual(fetchAfterDelete.status, 0, 'git fetch must fail after bare origin is deleted');
});
