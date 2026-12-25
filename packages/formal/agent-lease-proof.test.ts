// SPDX-License-Identifier: MIT
// Catches: a agent-lease.wasm that is not the proved program, on questions that its own test does not ask. That test comes along with the import,
// from beside its adapter: prove-core.sh runs this file with each planted mistake as PROGRAM, and it must then be red.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asProved } from '../contract/agent-lease-rattle.test.ts';

test('1000 more questions of agents: the file for every machine answers as the proved program does', () => {
  assert.equal(asProved(1000, 2), '6efdc406e22d4228990c071c9acf865b0aaeed904fb11f4faf61d15a03938dd3');
});
