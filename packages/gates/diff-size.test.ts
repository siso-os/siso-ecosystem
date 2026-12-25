import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDiffSize } from './diff-size.ts';

test('diff-size passes focused changes and ignores lockfiles, binary files and generated folders', () => {
  const numstat = [
    '45\t12\tsrc/feature.ts',
    '30\t0\tsrc/feature.test.ts',
    '5000\t1200\tpackage-lock.json',
    '900\t0\t.out/bundle.js',
    '-\t-\tassets/logo.png',
  ].join('\n');
  const r = checkDiffSize(numstat);
  assert.deepEqual([r.ok, r.severity, r.changedLines, r.ignoredFiles], [true, 'ok', 87, 3]);
});

test('diff-size warns past review sweet spot and fails past hard line cap', () => {
  const medium = checkDiffSize('300\t150\tsrc/refactor.ts\n');
  assert.deepEqual([medium.ok, medium.severity, medium.changedLines], [true, 'warn', 450]);

  const huge = checkDiffSize('900\t350\tsrc/monolith.ts\n');
  assert.deepEqual([huge.ok, huge.severity, huge.changedLines], [false, 'fail', 1250]);
  assert.match(huge.message, /split into smaller pull requests/);
});
