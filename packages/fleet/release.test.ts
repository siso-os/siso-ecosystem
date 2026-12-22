import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nextVersion, prepareRelease, releaseDue, replaceLockfileVersion, replacePackageVersion, runRelease } from './release.ts';
import { statusText } from './sync-meta.ts';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...ID, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test('nextVersion bumps patch and minor and rejects invalid versions', () => {
  assert.equal(nextVersion('3.1.2', 'patch'), '3.1.3');
  assert.equal(nextVersion('3.1.2', 'minor'), '3.2.0');
  assert.throws(() => nextVersion('3.1', 'patch'), /not X\.Y\.Z/);
});

test('replacePackageVersion and replaceLockfileVersion touch only repo version lines', () => {
  const pkg = '{\n  "name": "@siso/ecosystem",\n  "version": "3.1.2",\n  "private": true\n}\n';
  assert.equal(replacePackageVersion(pkg, '3.1.2', '3.1.3'),
    '{\n  "name": "@siso/ecosystem",\n  "version": "3.1.3",\n  "private": true\n}\n');
  const lock = JSON.stringify({
    name: '@siso/ecosystem',
    version: '3.1.2',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: '@siso/ecosystem', version: '3.1.2', devDependencies: { dep: '3.1.2' } },
      'node_modules/dep': { version: '3.1.2', resolved: 'https://example.invalid/dep.tgz' },
    },
  }, null, 2) + '\n';
  const next = replaceLockfileVersion(lock, '3.1.2', '3.1.3');
  const parsed = JSON.parse(next) as { version: string; packages: Record<string, { version?: string }> };
  assert.equal(parsed.version, '3.1.3');
  assert.equal(parsed.packages['']?.version, '3.1.3');
  assert.equal(parsed.packages['node_modules/dep']?.version, '3.1.2', 'dependency version stays untouched');
});

test('prepareRelease is idempotent: first call bumps tagged version, second call changes nothing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-rel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  const pkg = '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n';
  const lock = JSON.stringify({
    name: 'demo', version: '1.0.0', lockfileVersion: 3,
    packages: { '': { name: 'demo', version: '1.0.0' }, 'node_modules/x': { version: '1.0.0' } },
  }, null, 2) + '\n';
  writeFileSync(join(dir, 'package.json'), pkg);
  writeFileSync(join(dir, 'package-lock.json'), lock);
  writeFileSync(join(dir, 'shape-budget.json'), '{}');
  mkdirSync(join(dir, 'skills'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'tag', 'v1.0.0');

  const first = prepareRelease(dir, 'patch');
  assert.equal(first.bumped, true);
  assert.equal(first.version, '1.0.1');
  assert.deepEqual(first.changed, ['BEDROCK-STATUS.json', 'package-lock.json', 'package.json']);
  assert.equal(readFileSync(join(dir, 'BEDROCK-STATUS.json'), 'utf8'), statusText(dir));
  assert.match(statusText(dir), /"version": "1\.0\.1"/);
  const afterFirstPkg = readFileSync(join(dir, 'package.json'), 'utf8');
  const afterFirstLock = readFileSync(join(dir, 'package-lock.json'), 'utf8');

  const second = prepareRelease(dir, 'patch');
  assert.equal(second.bumped, false);
  assert.equal(second.version, '1.0.1');
  assert.deepEqual(second.changed, []);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), afterFirstPkg);
  assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), afterFirstLock);
  assert.equal(runRelease(dir, ['bad'], []), 2);

  // Another agent's 1.0.1 reached main first and is not tagged yet: this change needs a version of its own.
  git(dir, 'commit', '-qam', '1.0.1');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.equal(prepareRelease(dir, 'patch').version, '1.0.2');
});

const PLANE = ['packages/teeth/'];
test('a release is due once a change to a check has landed, however many did, and never while the last one has no tag', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-due-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'packages/teeth'), { recursive: true });
  const land = (path: string, text: string, message: string): void => {
    writeFileSync(join(dir, path), text);
    git(dir, 'add', path);
    git(dir, 'commit', '-q', '-m', message);
  };
  land('packages/teeth/rule.ts', '1', 'start');
  land('package.json', '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n', '1.0.0');
  const notDue = { due: false, version: '1.0.0', kind: 'patch', changes: [] };
  assert.deepEqual(releaseDue(dir, PLANE, 'main'), { ...notDue, why: 'v1.0.0 is on its way: it has no tag yet' });
  git(dir, 'tag', 'v1.0.0');
  land('app.ts', '1', 'the app only');
  assert.deepEqual(releaseDue(dir, PLANE, 'main'), { ...notDue, why: 'v1.0.0 carries every check on main' });

  land('packages/teeth/rule.ts', '2', 'The rule reads one more file');
  assert.deepEqual(releaseDue(dir, PLANE, 'main'), {
    due: true, version: '1.0.1', kind: 'patch', changes: ['The rule reads one more file'], why: '1 change(s) landed since v1.0.0',
  });
  land('packages/teeth/other.ts', '1', 'A new check\n\nRelease: minor');
  assert.deepEqual(releaseDue(dir, PLANE, 'main'), {
    due: true, version: '1.1.0', kind: 'minor', changes: ['A new check', 'The rule reads one more file'], why: '2 change(s) landed since v1.0.0',
  });

  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  assert.equal(runRelease(dir, ['due'], PLANE), 0);
  assert.equal(runRelease(join(dir, 'nowhere'), ['due'], PLANE), 1);
});
