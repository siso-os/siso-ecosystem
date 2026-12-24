import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmp, put } from '../../../test-support/support.ts';
import { treeHashes, treeSha } from '../lib/tree.ts';

test('a tree is named by every file a copy holds: what is linked or left out at the top is not in it, the same name deeper is', (t) => {
  const d = makeTmp(t);
  put(d, { 'src/a.ts': 'one', 'src/node_modules/kept.ts': 'two' });
  put(d, { 'node_modules/x.js': '1', '.bedrock/x': '1', '.siso-kit/x': '1', '.git/HEAD': '1', '.out/x': '1' });
  assert.deepEqual(treeHashes(d).map(([f]) => f), ['src/a.ts', 'src/node_modules/kept.ts']);
  const before = treeSha(d);
  put(d, { 'node_modules/x.js': '2', '.out/x': '2' });
  assert.equal(treeSha(d), before);
  put(d, { 'src/a.ts': 'three' });
  assert.notEqual(treeSha(d), before);
});
test('a link is named by where it points', (t) => {
  const d = makeTmp(t), link = join(d, 'link');
  symlinkSync('here', link);
  const before = treeSha(d);
  rmSync(link);
  symlinkSync('there', link);
  assert.notEqual(treeSha(d), before);
  assert.deepEqual(treeHashes(d), [['link', 'link:there']]);
});
