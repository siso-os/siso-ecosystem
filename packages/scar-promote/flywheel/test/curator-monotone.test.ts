// The curator gate's M condition, pure and fast: every coordinate the head loses against the base is named.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monotoneLosses, type State } from '../bin/siso-curator-gate.ts';

const base: State = { E: ['t1', 't2'], K: ['M-1', 'M-2'], R: ['r1'], V: { loc: 10 } };

test('M: an unchanged head loses nothing', () => {
  assert.deepEqual(monotoneLosses(base, base, new Set(['t1', 't2']), 'add-test'), []);
});

test('M: one lost kill, one lost test, one lost registry row and a metric that went up are each named', () => {
  const head: State = { E: ['t1'], K: ['M-2', 'M-3'], R: [], V: { loc: 11 } };
  assert.deepEqual(monotoneLosses(base, head, new Set(['t1']), 'add-test'), ['E lost t2', 'K lost M-1', 'R lost r1', 'V up loc 10->11']);
  assert.deepEqual(monotoneLosses(base, { ...base, K: ['M-2'] }, new Set(['t1', 't2']), 'add-test'), ['K lost M-1'], 'a single lost kill is enough');
});

test('M: a delete-dead item may drop tests, never kills', () => {
  assert.deepEqual(monotoneLosses(base, { ...base, E: [] }, new Set(), 'delete-dead'), []);
  assert.deepEqual(monotoneLosses(base, { ...base, K: [] }, new Set(['t1', 't2']), 'delete-dead'), ['K lost M-1, M-2']);
});
