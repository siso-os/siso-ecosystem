// SPDX-License-Identifier: MIT
// Catches: a money.wasm that is not the proved split, on questions that its own test does not ask. That test comes along with the import, beside
// its adapter: prove-core.sh runs this file with each planted mistake as PROGRAM, and it must then be red.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askedAsProved } from '../contract/money-rattle.test.ts';

test('20 000 more questions: the split of every machine answers as the proved program', () => {
  assert.equal(askedAsProved(20_000, 435), '174d2a58b8bc2613622ccb9e3f18ce6ea872892fa3d213b9c0d0e5de8891b044');
});
