// The stamped launcher sets a machine up by itself: an upgrade that lands in a repo needs nobody to fetch the kit or run
// npm ci there. Offline: the public repo is a local one, and npm is a script that writes down how it was called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeTmp, put as putIn } from '../../test-support/support.ts';

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

interface Ran { readonly code: number | null; readonly out: string; readonly err: string }
interface Machine { readonly client: string; readonly kit: string; readonly calls: () => string[]; readonly run: (env?: NodeJS.ProcessEnv) => Ran }

/** A machine that has never seen the kit: a client repo, the public repo, an empty store and no checkout beside it. */
function machine(t: TestContext): Machine {
  const root = makeTmp(t, 'launcher-fresh');
  const put = (path: string, body: string): void => putIn(root, { [path]: body });
  put('public/bin/siso-kit.ts', "export function main(): number { process.stdout.write('ran the kit\\n'); return 0; }\n");
  put('public/bin/siso-one-pass.ts', "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('node_modules', { recursive: true });\n"
    + "writeFileSync('node_modules/engine', String(process.argv[2]));\n");
  put('public/package.json', '{"type":"module"}');
  put('public/package-lock.json', '{}');
  put('public/.gitignore', 'node_modules\n');
  git(join(root, 'public'), 'init', '-q');
  git(join(root, 'public'), 'add', '-A');
  git(join(root, 'public'), 'commit', '-q', '-m', 'kit');
  const ref = git(join(root, 'public'), 'rev-parse', 'HEAD');
  put('work/app/kit.lock', JSON.stringify({ schema: 'siso.kit-lock/2', bedrockRef: ref }));
  put('work/app/.agents/siso-kit.ts', readFileSync(join(import.meta.dirname, '../..', 'packages/kit/launcher.ts'), 'utf8'));
  // Like npm: it needs both files, and an install that fails has already written half a folder.
  put('path/npm', ['#!/bin/sh', `echo "$*" >> ${join(root, 'npm.log')}`, '[ -f package.json ] && [ -f package-lock.json ] || exit 1',
    '[ -n "$NPM_EMPTY" ] || mkdir -p node_modules', '[ -z "$NPM_FAILS" ] || exit 1',
    '[ -n "$NPM_EMPTY" ] || { mkdir -p node_modules/.bin; echo mine > node_modules/.package-lock.json; }', ''].join('\n'));
  chmodSync(join(root, 'path/npm'), 0o755);
  const base: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${join(root, 'path')}:${process.env['PATH'] ?? ''}`, SISO_KIT_STORE: join(root, 'store'), SISO_KIT_ORIGIN: join(root, 'public'),
  };
  for (const k of ['SISO_KIT', 'SISO_BEDROCK', 'NODE_TEST_CONTEXT']) delete base[k];
  return {
    client: join(root, 'work/app'), kit: join(root, 'store', ref),
    calls: () => (existsSync(join(root, 'npm.log')) ? readFileSync(join(root, 'npm.log'), 'utf8').trim().split('\n') : []),
    run: (env = {}) => {
      const opts = { cwd: join(root, 'work/app'), env: { ...base, ...env }, encoding: 'utf8' } as const;
      const r = spawnSync(process.execPath, ['.agents/siso-kit.ts', 'doctor', '.'], opts);
      return { code: r.status, out: r.stdout, err: r.stderr };
    },
  };
}

test('a machine that never had the pinned kit gets it from the public repo, with its packages, once', (t) => {
  const m = machine(t);
  const first = m.run();
  assert.deepEqual([first.code, first.out], [0, 'ran the kit\n'], first.err);
  assert.match(first.err, /getting the pinned kit [0-9a-f]{12}, once for this machine/);
  assert.match(m.calls()[0] ?? '', /^ci --ignore-scripts /, 'no package script runs, as in the stamped CI job');
  assert.equal(m.calls()[1], 'rebuild @ast-grep/cli');
  assert.ok(existsSync(join(m.kit, 'node_modules/.bin')));
  assert.equal(readFileSync(join(m.kit, 'node_modules/engine'), 'utf8'), 'fetch', 'the engine of the gates comes with the kit');
  const second = m.run();
  assert.deepEqual([second.code, second.out, second.err], [0, 'ran the kit\n', '']);
  assert.equal(m.calls().length, 2, 'the second run installs nothing');
  assert.deepEqual(readdirSync(dirname(m.kit)), [m.kit.split('/').at(-1)], 'no half-built folder stays behind');
});

test('packages that fail to install are said, do not stop the kit, and are tried again', (t) => {
  const m = machine(t);
  for (const fault of [{ NPM_FAILS: '1' }, { NPM_EMPTY: '1' }]) {
    const failed = m.run(fault);
    assert.deepEqual([failed.code, failed.out], [0, 'ran the kit\n'], failed.err);
    assert.match(failed.err, /packages did not install; the next run tries again.\nFix: run npm ci in /);
    assert.ok(!existsSync(join(m.kit, 'node_modules')), 'half an install never reaches the kit');
  }
  assert.equal(m.run().err, '');
  assert.ok(existsSync(join(m.kit, 'node_modules/.bin')));
});

test('a dead link where the packages should be is replaced', (t) => {
  const m = machine(t);
  m.run();
  rmSync(join(m.kit, 'node_modules'), { recursive: true });
  symlinkSync(join(m.client, 'gone'), join(m.kit, 'node_modules'));
  assert.equal(m.run().code, 0);
  assert.ok(lstatSync(join(m.kit, 'node_modules')).isDirectory());
});

test('a kit that can be had from nowhere is refused, and the message names the place it asked', (t) => {
  const m = machine(t);
  const r = m.run({ SISO_KIT_ORIGIN: join(m.client, 'no-such-repo') });
  assert.equal(r.code, 2);
  assert.match(r.err, /in no checkout .* could not be fetched from .*no-such-repo/);
});

test('a checkout beside the repo that has not seen the commit yet fetches it, before the public repo is asked', (t) => {
  const m = machine(t);
  const beside = join(m.client, '..', 'siso-ecosystem'), source = join(m.client, '../../public');
  git(join(m.client, '..'), 'clone', '-q', source, beside); // before the commit: a local clone copies every object there is
  git(source, 'commit', '-q', '--allow-empty', '-m', 'later');
  const later = git(source, 'rev-parse', 'HEAD');
  putIn(m.client, { 'kit.lock': JSON.stringify({ schema: 'siso.kit-lock/2', bedrockRef: later }) });
  const r = m.run({ SISO_KIT_ORIGIN: join(m.client, 'no-such-repo') });
  assert.deepEqual([r.code, r.out], [0, 'ran the kit\n'], r.err);
});

/** A second release on the same machine: the same packages unless `dependency` says otherwise. */
function release(m: Machine, version: string, dependency = '1.0.0'): string {
  const source = join(m.client, '../../public');
  const lock = { version, packages: { '': { version }, 'node_modules/linter': { version: dependency } } };
  putIn(source, { 'package-lock.json': JSON.stringify(lock, null, 2) });
  git(source, 'commit', '-q', '-am', version);
  const ref = git(source, 'rev-parse', 'HEAD');
  putIn(m.client, { 'kit.lock': JSON.stringify({ schema: 'siso.kit-lock/2', bedrockRef: ref }) });
  return join(dirname(m.kit), ref);
}
const installs = (m: Machine): number => m.calls().filter((c) => c.startsWith('ci ')).length;

test('a release that wants the same packages copies them from the version before it, and npm is not asked', (t) => {
  const m = machine(t);
  const one = release(m, '1.0.0');
  assert.equal(m.run().code, 0);
  putIn(one, { 'node_modules/linter/index.js': 'the linter' });
  symlinkSync('../linter/index.js', join(one, 'node_modules/.bin/lint'));
  const two = release(m, '1.0.1');
  const r = m.run();
  assert.deepEqual([r.code, r.out], [0, 'ran the kit\n'], r.err);
  assert.equal(readFileSync(join(two, 'node_modules/linter/index.js'), 'utf8'), 'the linter');
  assert.equal(readlinkSync(join(two, 'node_modules/.bin/lint')), '../linter/index.js', 'a link stays inside its own version');
  assert.equal(installs(m), 1);
  rmSync(one, { recursive: true });
  assert.equal(readFileSync(join(two, 'node_modules/.bin/lint'), 'utf8'), 'the linter', 'the copy does not need the version it came from');
});

test('npm installs when the packages differ, or when the other version has half an install or a link', (t) => {
  const m = machine(t);
  const one = release(m, '1.0.0');
  m.run();
  release(m, '1.0.1', '2.0.0');
  m.run();
  assert.equal(installs(m), 2, 'another linter version is another install');
  rmSync(join(one, 'node_modules/.package-lock.json'));
  const three = release(m, '1.0.2');
  m.run();
  assert.equal(installs(m), 3, 'half an install is not copied');
  rmSync(join(one, 'node_modules'), { recursive: true });
  rmSync(three, { recursive: true });
  putIn(m.client, { 'checkout/.package-lock.json': 'moved on' });
  symlinkSync(join(m.client, 'checkout'), join(one, 'node_modules'));
  const four = release(m, '1.0.3');
  m.run();
  assert.equal(installs(m), 4, 'packages behind a link are not copied');
  assert.ok(lstatSync(join(four, 'node_modules')).isDirectory());
});

test('the copy asks the disk to share the files, and one that fails leaves the install to npm', (t) => {
  const m = machine(t);
  release(m, '1.0.0');
  m.run();
  const path = join(m.client, '../../path');
  putIn(path, { cp: ['#!/bin/sh', 'echo "$*" > "$0.log"', 'mkdir -p "$4/half"', 'exit 1', ''].join('\n') });
  chmodSync(join(path, 'cp'), 0o755);
  const two = release(m, '1.0.1');
  assert.equal(m.run().code, 0);
  assert.match(readFileSync(join(path, 'cp.log'), 'utf8'), process.platform === 'darwin' ? /^-c -R / : /^-a --reflink=auto /);
  assert.equal(installs(m), 2);
  assert.ok(existsSync(join(two, 'node_modules/.bin')) && !existsSync(join(two, 'node_modules/half')), 'nothing of the failed copy is left');
});

function hasHardlinkedObjects(repoDir: string): boolean {
  const objectsDir = join(repoDir, '.git', 'objects');
  return readdirSync(objectsDir)
    .filter((sub) => /^[0-9a-f]{2}$/.test(sub))
    .some((sub) => readdirSync(join(objectsDir, sub)).some((f) => statSync(join(objectsDir, sub, f)).nlink >= 2));
}

test('a remote origin fetches only the pinned commit at depth 1, and falls back to full clone when arbitrary SHA fetch is disabled', (t) => {
  const m = machine(t);
  const source = join(m.client, '../../public');
  git(source, 'commit', '-q', '--allow-empty', '-m', 'second');
  const middle = git(source, 'rev-parse', 'HEAD');
  git(source, 'commit', '-q', '--allow-empty', '-m', 'third');
  putIn(m.client, { 'kit.lock': JSON.stringify({ schema: 'siso.kit-lock/2', bedrockRef: middle }) });

  git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const remoteUrl = pathToFileURL(source).href;
  const shallowDir = join(dirname(m.kit), middle);
  const shallowRun = m.run({ SISO_KIT_ORIGIN: remoteUrl });
  assert.deepEqual([shallowRun.code, shallowRun.out], [0, 'ran the kit\n'], shallowRun.err);
  assert.equal(git(shallowDir, 'rev-parse', 'HEAD'), middle);
  assert.equal(git(shallowDir, 'rev-list', '--count', 'HEAD'), '1', 'remote fetch brings only one commit');
  assert.ok(existsSync(join(shallowDir, '.git', 'shallow')));
  assert.equal(git(shallowDir, 'status', '--porcelain'), '');

  rmSync(shallowDir, { recursive: true, force: true });
  git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'false');
  git(source, 'config', 'uploadpack.allowReachableSHA1InWant', 'false');
  const fallbackRun = m.run({
    SISO_KIT_ORIGIN: remoteUrl,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'protocol.version',
    GIT_CONFIG_VALUE_0: '0',
  });
  assert.deepEqual([fallbackRun.code, fallbackRun.out], [0, 'ran the kit\n'], fallbackRun.err);
  assert.equal(git(shallowDir, 'rev-parse', 'HEAD'), middle);
  assert.equal(git(shallowDir, 'rev-list', '--count', 'HEAD'), '2', 'fallback clones full history when shallow SHA fetch is refused');
  assert.ok(!existsSync(join(shallowDir, '.git', 'shallow')));
  assert.equal(git(shallowDir, 'status', '--porcelain'), '');

  rmSync(shallowDir, { recursive: true, force: true });
  const localRun = m.run();
  assert.deepEqual([localRun.code, localRun.out], [0, 'ran the kit\n'], localRun.err);
  assert.ok(!existsSync(join(shallowDir, '.git', 'shallow')), 'local checkout uses hardlinked clone, not shallow fetch');
  assert.ok(hasHardlinkedObjects(shallowDir), 'local checkout hardlinks git objects on the same filesystem');
});
