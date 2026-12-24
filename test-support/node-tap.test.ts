// The text our result readers are tested on is the text node prints: one real run holds every kind of result.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessVerdict, runCmd } from '../packages/truth/index.ts';
import { tapOf } from './node-tap.ts';
import type { Told } from './node-tap.ts';
import { makeTmp, put } from './support.ts';

const KINDS: readonly Told[] = [
  { name: 'good' }, { name: 'bad', how: 'fail', error: 'planted' }, { name: 'later', how: 'skip' }, { name: 'someday', how: 'todo' }];
/** Times differ on every run, and of a failure's details the readers use the message alone. */
const read = (tap: string): string[] =>
  tap.split('\n').filter((l) => (!/^ {2,}/.test(l) || /^ {2}error: /.test(l)) && !l.startsWith('# duration_ms'));

test('tapOf prints what node prints for a pass, a failure, a skip and a todo', async (t) => {
  const dir = makeTmp(t);
  put(dir, { 'kinds.test.mjs': "import { test } from 'node:test';\ntest('good', () => {});\ntest('bad', () => { throw new Error('planted'); });\n"
    + "test.skip('later', () => {});\ntest.todo('someday');\n" });
  const real = await runCmd('node --test --test-reporter=tap kinds.test.mjs', { cwd: dir });
  assert.equal(real.status, 1, real.out);
  assert.deepEqual(read(tapOf(KINDS)), read(real.out));
});

test('only a list of passes reads as a clean green', () => {
  const says = (tests: readonly Told[]): boolean => harnessVerdict('node --test a.test.ts', tapOf(tests)).ok;
  assert.deepEqual([says([{ name: 'a' }, { name: 'b' }]), says([])], [true, false]);
  for (const how of ['fail', 'skip', 'todo'] as const) assert.equal(says([{ name: 'a' }, { name: 'b', how }]), false, how);
});
