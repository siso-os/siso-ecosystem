// SPDX-License-Identifier: MIT
// Catches: a egress-relay.wasm that is not the proved program, on questions that its own test does not ask. That test comes along with the import,
// from beside its adapter: prove-core.sh runs this file with each planted mistake as PROGRAM, and it must then be red.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asProved } from '../contract/egress-relay-rattle.test.ts';

test('20 000 more things that happen to a relay: the file for every machine answers as the proved program does', () => {
  assert.equal(asProved(20_000, 2), 'f643856cb17be02c9306d8e8d2ad8d7b738d73d427943a8735acb8fc8e3a957a');
});
