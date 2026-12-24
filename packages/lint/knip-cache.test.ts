// A warm knip has to say what a cold one says. Each change here leaves some file untouched whose answer changes all the same.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, makeTmp, put, ROOT } from '../../test-support/harness.ts';
import { knipCache, knipCacheDir } from './knip-cache.api.ts';

const KNIP = join(ROOT, 'node_modules/.bin/knip');
const KINDS = { full: [], production: ['--production', '--include', 'files,dependencies,unlisted,unresolved'] } as const;

test('a warm knip says what a cold one says, also when a file an untouched file imports goes, comes back or is ignored', (t) => {
  const repo = makeTmp(t, 'knip-cache');
  git(repo, 'init', '-q');
  put(repo, { '.gitignore': '.out/\n', 'package.json': '{"name":"fx","type":"module"}\n',
    'knip.json': '{"entry":["src/main.ts!"],"project":["src/**/*.ts!"]}\n',
    'src/main.ts': "import { b } from './a.ts'\nb()\n", 'src/a.ts': "export { b } from './b.ts'\n", 'src/b.ts': 'export const b = () => 1\n' });
  const run = (kind: keyof typeof KINDS, cache: readonly string[]): string => {
    const r = spawnSync(KNIP, [...KINDS[kind], '--no-progress', '--reporter', 'compact', ...cache], { cwd: repo, encoding: 'utf8' });
    return `${String(r.status)} ${r.stdout.trim()}`;
  };
  const steps: [string, () => void, number][] = [
    ['all there', () => { git(repo, 'add', '.'); }, 0],
    ['a tracked file is gone', () => { rmSync(join(repo, 'src/b.ts')); }, 1],
    ['it is back', () => { put(repo, { 'src/b.ts': 'export const b = () => 1\n' }); }, 0],
    ['a new file nothing uses', () => { put(repo, { 'src/c.ts': 'export const c = 1\n' }); }, 1],
    ['an entry reaches it', () => { put(repo, { 'knip.json': '{"entry":["src/{main,c}.ts!"],"project":["src/**/*.ts!"]}\n' }); }, 0],
    ['an import of a package nobody lists', () => { put(repo, { 'src/c.ts': "import 'left-pad'\n" }); }, 1],
    ['it is listed', () => { put(repo, { 'package.json': '{"name":"fx","type":"module","dependencies":{"left-pad":"1.0.0"}}\n' }); }, 0],
  ];
  for (const [what, change, status] of steps) {
    change();
    for (const kind of ['full', 'production'] as const) {
      const cold = run(kind, []), warm = run(kind, knipCache(repo, kind));
      assert.equal(warm, cold, `${kind}: ${what}`);
      assert.equal(cold.startsWith(String(status)), true, `${kind}: ${what}: ${cold}`);
    }
  }
});

test('the cache is kept while only the text of files changes, and is not used outside git', (t) => {
  const repo = makeTmp(t, 'knip-cache-kept'), kept = join(repo, knipCacheDir('full'), 'kept');
  git(repo, 'init', '-q');
  put(repo, { '.gitignore': '.out/\n', 'package.json': '{}', 'a.ts': 'one' });
  assert.deepEqual(knipCache(repo, 'full'), ['--cache', '--cache-location', '.out/knip-cache/full']);
  put(repo, { [`${knipCacheDir('full')}/kept`]: '', 'a.ts': 'two' });
  knipCache(repo, 'full');
  assert.ok(existsSync(kept), 'another text keeps it');
  put(repo, { 'package.json': '{"a":1}' });
  knipCache(repo, 'full');
  assert.ok(!existsSync(kept), 'another package.json does not');
  const bare = makeTmp(t, 'knip-cache-no-git');
  put(bare, { [`${knipCacheDir('full')}/kept`]: '' });
  assert.deepEqual(knipCache(bare, 'full'), []);
  assert.ok(!existsSync(join(bare, knipCacheDir('full'))));
});
