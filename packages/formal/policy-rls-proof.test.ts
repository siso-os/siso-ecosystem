// SPDX-License-Identifier: MIT
// Catches: a policy-rls.wasm that is not the proved policy for bytes that its own test does not ask: any role, action and id from 0 to 255. That
// test comes along with the import, beside its adapter: prove-core.sh runs this file with each planted mistake as PROGRAM, and it must then be red.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIONS, ROLES } from '../contract/policy-rls.ts';
import { askedAsProved } from '../contract/policy-rls.test.ts';

test('a role or an action past the last one is refused, whatever the ids are', () => {
  const past = Array.from({ length: 256 }, (_, n) => n), id = (n: number): number => (n * 37) % 256;
  const questions = past.flatMap((role) => past.map((action) => [role, action, id(role), id(action), 7, 7, role % 2]));
  const said = askedAsProved(Uint8Array.from(questions.flat()));
  assert.deepEqual(questions.filter(([role = 0, action = 0], k) => said[k] === 1 && (role >= ROLES.length || action >= ACTIONS.length)), []);
  assert.ok(said.includes(1));
});
