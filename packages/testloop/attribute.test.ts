import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attribute } from './index.ts';

const event = (t: 'pass' | 'fail', file: string, name: string, msg = '', how: 'ran' | 'left out' = 'ran') =>
  ({ t, file: `/r/${file}`, name, nesting: 1, suite: false, ms: 1, skip: how === 'left out', todo: false, msg });
const run = (files: readonly string[], ...events: ReturnType<typeof event>[]) =>
  attribute({ files, isolation: files.length === 1 ? 'process' : 'none' }, '/r', events, { code: 0, signal: null, timedOut: false }, 9);

test('a file run alone answers for the tests of a file it imports: they count, and one skipped there is no clean green', () => {
  const own = event('pass', 'a.test.ts', 'mine'), other = event('pass', 'b.test.ts', 'imported');
  assert.deepEqual(run(['a.test.ts'], own, other).map((r) => [r.ok, r.counts.pass]), [[true, 2]]);
  const [skipped] = run(['a.test.ts'], own, event('pass', 'b.test.ts', 'imported', '', 'left out'));
  assert.deepEqual([skipped?.ok, skipped?.counts, skipped?.errors], [false, { pass: 1, fail: 0, skip: 1, todo: 0 }, ['1 skipped, 0 todo: not a clean green']]);
  const [failed] = run(['a.test.ts'], own, event('fail', 'b.test.ts', 'imported', 'no'));
  assert.deepEqual([failed?.ok, failed?.errors], [false, ['imported: no']]);
});

test('of files that share a process each answers for its own, and a failure that is nobody\'s is everybody\'s', () => {
  const both = ['a.test.ts', 'b.test.ts'], greens = both.map((f) => event('pass', f, f.slice(0, 1)));
  assert.deepEqual(run(both, ...greens).map((r) => [r.ok, r.counts.pass]), [[true, 1], [true, 1]]);
  assert.deepEqual(run(both, ...greens, event('fail', 'c.test.ts', 'stray', 'no')).map((r) => r.errors),
    both.map(() => ['unattributed failure: stray: no']));
});
