// SPDX-License-Identifier: MIT
// Catches: a external-write.wasm that is not the proved program, on questions that its own test does not ask. That test comes along with the import,
// from beside its adapter: prove-core.sh runs this file with each planted mistake as PROGRAM, and it must then be red.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asProved } from '../contract/external-write-rattle.test.ts';

test('20 000 more things that happen to a write: the file for every machine answers as the proved program does', () => {
  assert.equal(asProved(20_000, 2), '175c209b4b795293884da0473b994919cea4e76fc74e30c7a530082add1ca40e');
});
