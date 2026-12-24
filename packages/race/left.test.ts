// Two programs that print the same and leave different files are not the same, and nobody may start from what another one left.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { leftBehind, look } from './left.ts';

const trees = (): readonly [string, string] => {
  const dir = mkdtempSync(join(tmpdir(), 'left-test-'));
  test.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return ['tree', 'pristine'].map((name) => {
    const at = join(dir, name);
    for (const d of ['sub/deep', '.git', 'node_modules']) mkdirSync(join(at, d), { recursive: true });
    for (const f of ['same', 'edited', 'gone', 'run.sh', 'swapped', 'sub/deep/one']) writeFileSync(join(at, f), `${f}, as it was`);
    symlinkSync('same', join(at, 'link'));
    return at;
  }) as [string, string];
};
/** Lets `doIt` loose on a tree. What it left is returned, and the tree must then be what it was. */
const after = (doIt: (at: (file: string) => string, tree: string) => void): Record<string, string> => {
  const [tree, pristine] = trees(), before = look(tree);
  doIt((file) => join(tree, file), tree);
  const left = Object.fromEntries(leftBehind(tree, before, pristine));
  assert.deepEqual([...look(tree).keys()].toSorted(), [...before.keys()].toSorted());
  assert.deepEqual(Object.fromEntries(leftBehind(tree, before, pristine)), {}, 'put back');
  for (const f of ['same', 'edited', 'gone', 'swapped', 'sub/deep/one']) assert.equal(readFileSync(join(tree, f), 'utf8'), `${f}, as it was`);
  assert.deepEqual([readlinkSync(join(tree, 'link')), lstatSync(join(tree, 'run.sh')).mode], ['same', lstatSync(join(pristine, 'run.sh')).mode]);
  return left;
};

test('every file made, changed, moved or taken away is seen, and put back', () => {
  const left = after((at) => {
    writeFileSync(at('new'), 'n'); writeFileSync(at('edited'), 'edited, as IT was'); rmSync(at('gone')); chmodSync(at('run.sh'), 0o755);
    rmSync(at('link')); symlinkSync('edited', at('link')); renameSync(at('sub/deep'), at('sub/moved'));
  });
  assert.deepEqual(Object.keys(left), ['edited', 'gone', 'link', 'new', 'run.sh', 'sub/deep', 'sub/deep/one', 'sub/moved', 'sub/moved/one']);
  assert.deepEqual([left['gone'], left['link'], left['sub/deep/one'], left['sub/moved']], ['(gone)', 'a link to edited', '(gone)', 'a folder']);
  assert.match(left['run.sh'] ?? '', /^755 [0-9a-f]{16}$/);
});

test('a folder left empty, a file that became a folder and a folder that became a file are seen, and put back', () => {
  const left = after((at) => {
    mkdirSync(at('empty')); rmSync(at('swapped')); mkdirSync(at('swapped')); writeFileSync(at('swapped/in'), 'x');
    rmSync(at('sub'), { recursive: true }); writeFileSync(at('sub'), 'x');
  });
  assert.deepEqual([left['empty'], left['swapped'], left['sub/deep/one']], ['a folder', 'a folder', '(gone)']);
  assert.match(left['sub'] ?? '', /^6\d\d /);
});

test('where the copy stands does not matter, nor a file written again as it was, nor git\'s and npm\'s own folders', () => {
  const says = (tree: string): string => `made in ${tree}/out`;
  const make = (at: (f: string) => string, tree: string): void => { writeFileSync(at('log'), says(tree)); symlinkSync(at('same'), at('to')); };
  const one = after(make), two = after(make);
  assert.deepEqual([one, one['to']], [two, 'a link to <tree>/same']);
  const [tree, pristine] = trees(), before = look(tree);
  writeFileSync(join(tree, 'same'), 'same, as it was');
  for (const own of ['.git/index', 'node_modules/cache']) writeFileSync(join(tree, own), 'x');
  assert.equal(leftBehind(tree, before, pristine).size, 0);
  assert.ok(existsSync(join(tree, '.git/index')));
});
