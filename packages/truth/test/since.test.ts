import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';
import { changedSince, install } from '../lib/since.ts';

function git(dir: string, ...args: readonly string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const save = (dir: string, file: string): string => {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
};

test('what a change touches is what differs from where it left main, not what main got since', (t) => {
  const dir = makeTmp(t, 'since');
  git(dir, 'init', '-q', '-b', 'main');
  save(dir, 'old.ts');
  git(dir, 'switch', '-qc', 'mine');
  save(dir, 'my page.ts');
  save(dir, 'other.ts');
  git(dir, 'switch', '-q', 'main');
  const main = save(dir, 'theirs.ts');
  git(dir, 'switch', '-q', 'mine');
  assert.deepEqual(changedSince(dir, main), ['my page.ts', 'other.ts']);
  assert.throws(() => changedSince(dir, 'gone'), /^Error: cannot compare with gone: fatal: .*gone/);
});

/** A project, and an npm that writes down what it is asked and does as it is told. */
function project(t: TestContext, needs: unknown, npm: string): { readonly dir: string; readonly npm: string; readonly asked: () => string } {
  const dir = makeTmp(t, 'install'), tool = join(dir, 'npm.sh'), log = join(dir, 'asked');
  writeFileSync(log, '');
  writeFileSync(tool, `#!/bin/sh\necho "$PWD: $*" >> "${log}"\n${npm}\n`);
  chmodSync(tool, 0o755);
  if (needs !== undefined) writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: needs }));
  return { dir, npm: tool, asked: () => readFileSync(log, 'utf8') };
}
test('packages are installed from the lock file, once, and only for a program that needs any', (t) => {
  for (const needs of [undefined, {}]) {
    const p = project(t, needs, 'exit 1');
    assert.deepEqual([install(p.dir, p.npm), p.asked()], [null, '']);
  }
  const p = project(t, { cake: '1.0.0' }, 'mkdir node_modules');
  assert.equal(install(p.dir, p.npm), 'its packages are not installed, and there is no package-lock.json to install them from');
  writeFileSync(join(p.dir, 'package-lock.json'), '{}');
  assert.deepEqual([install(p.dir, p.npm), install(p.dir, p.npm)], [null, null]);
  assert.match(p.asked(), /^[^\n]+: ci --no-audit --no-fund\n$/);
});
test('when they cannot be installed, the first errors say why, without what npm says besides', (t) => {
  const said = ['npm warn old', 'npm error one', 'npm error two', 'npm error three', 'npm error four'].map((l) => `echo "${l}" >&2`).join('\n');
  const p = project(t, { cake: '1.0.0' }, `${said}\nexit 1`);
  writeFileSync(join(p.dir, 'package-lock.json'), '{}');
  assert.equal(install(p.dir, p.npm), '`npm ci` failed: npm error one npm error two npm error three');
  assert.match(String(install(p.dir, join(p.dir, 'no-npm'))), /^`npm ci` failed: spawnSync .*no-npm ENOENT$/);
});
