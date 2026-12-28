// What the gates read: every file git shows, the ones it tracks although they are ignored, and what one look at each file saw.
//   TZ=UTC node --test packages/gates/v2/source.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../../test-support/support.ts';
import { walk } from '../../scan/scan.api.ts';
import { globAnyTest, globTest, listSources } from './source.ts';

const FILES = { 'a.ts': 'one\n', 'gone.ts': 'x\n', 'gen/kept.ts': 'made\n', 'old/b.ts': 'old\n', '.gitignore': 'gen/\nlocal.ts\n' };

test('a listing: tracked, new and tracked-though-ignored files, each looked at once, with when it began', (t) => {
  const repo = makeTmp(t), began = Date.now();
  put(repo, FILES);
  symlinkSync('a.ts', join(repo, 'link.ts'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', '-A', '-f'], { cwd: repo });
  rmSync(join(repo, 'gone.ts'));
  put(repo, { 'new.ts': 'fresh one\n', 'local.ts': 'mine\n', 'node_modules/x/i.ts': 'x\n' });
  const s = listSources(repo, ['old/**']);
  assert.equal(s.git, true);
  assert.deepEqual(s.files, ['.gitignore', 'a.ts', 'gen/kept.ts', 'new.ts']);
  assert.deepEqual(s.trackedIgnored, ['gen/kept.ts']);
  assert.ok(s.allVisible.includes('old/b.ts') && !s.allVisible.includes('gone.ts') && !s.allVisible.includes('link.ts'));
  assert.deepEqual(s.unhidden, ['.gitignore', 'a.ts', 'new.ts', 'old/b.ts']);
  assert.deepEqual(s.unhidden, walk(repo), 'as a walk that reads .gitignore finds them');
  assert.equal(s.sizes.get('new.ts'), 10);
  for (const f of s.files) assert.deepEqual(s.stats.get(f), lstatSync(join(repo, f), { bigint: true }), f);
  assert.ok(s.at >= began && s.at <= Date.now());
  assert.deepEqual(listSources(repo, [], new Set(['a.ts', 'gone.ts'])).files, ['a.ts']);
  put(repo, { 'inner/x.ts': 'x\n' });
  execFileSync('git', ['init', '-q'], { cwd: join(repo, 'inner') });
  assert.equal(listSources(repo).unhidden, null, 'git does not say what a repository inside this one holds');
});

test('no path asked for is nothing to read; a folder without git is walked', (t) => {
  const repo = makeTmp(t);
  put(repo, { ...FILES, 'node_modules/x/i.ts': 'x\n' });
  const none = listSources(repo, [], new Set());
  assert.deepEqual([none.files, none.allVisible, none.git, none.stats.size, none.sizes.size], [[], [], true, 0, 0]);
  const s = listSources(repo, ['old/**']);
  assert.deepEqual([s.git, s.files, s.trackedIgnored], [false, ['.gitignore', 'a.ts', 'gen/kept.ts', 'gone.ts'], []]);
  assert.equal(s.unhidden, null);
  assert.deepEqual([...s.stats.keys()].toSorted(), s.allVisible);
  assert.ok(Math.abs(s.at - Date.now()) < 60_000);
});

test('globAnyTest combines globs with exact regex-safe parity, and listSources handles multi-exclude and excluded tracked-ignored files', (t) => {
  assert.equal(globAnyTest([])('a.ts'), false);
  const patterns = ['old/**', '**/gen/*.ts', 'a?.ts', 'weird/[x](y)+z|w.ts'];
  const combined = globAnyTest(patterns), each = patterns.map(globTest);
  const samples = [
    'old/b.ts', 'old/sub/c.ts', 'gen/x.ts', 'pkg/gen/x.ts', 'pkg/gen/sub/x.ts',
    'a1.ts', 'a/b.ts', 'weird/[x](y)+z|w.ts', 'weird/x(y)+z|w.ts', 'weird/[x]yz.ts', '',
  ];
  for (const s of samples) assert.equal(combined(s), each.some((fn) => fn(s)), s);
  assert.equal(globAnyTest(['a.ts'])('a.ts'), true);
  assert.equal(globAnyTest(['a.ts'])('axts'), false);

  const repo = makeTmp(t);
  put(repo, {
    '.gitignore': 'gen/\n',
    'a.ts': 'ok\n',
    'gen/kept.ts': 'ignored-and-tracked\n',
    'gen/drop.ts': 'excluded-ignored\n',
    'weird/[x](y)+z|w.ts': 'meta\n',
    'old/b.ts': 'old\n',
  });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', '-A', '-f'], { cwd: repo });
  const s = listSources(repo, ['old/**', 'gen/drop.ts', 'weird/[x](y)+z|w.ts']);
  assert.deepEqual(s.files, ['.gitignore', 'a.ts', 'gen/kept.ts']);
  assert.deepEqual(s.trackedIgnored, ['gen/kept.ts']);
  assert.equal(s.sizes.has('gen/drop.ts'), true, 'tracked-ignored stats match pre-exclude lstat behavior');
  assert.deepEqual(listSources(repo, ['old/**'], new Set(['gen/kept.ts', 'gen/drop.ts', 'a.ts'])).trackedIgnored, ['gen/drop.ts', 'gen/kept.ts']);
});
