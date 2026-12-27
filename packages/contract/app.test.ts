import assert from 'node:assert/strict';
import test from 'node:test';
import { WriteCaps } from './app.ts';

test('app exposes target caps and refuses an empty delete without using its allowance', () => {
  const cap = new WriteCaps([{ verb: 'delete', cap: 1, perMs: 3600000, kind: 'destroy' }], () => 0);
  assert.equal(cap.authorize('delete', 0).ok, false);
  assert.equal(cap.authorize('delete', 1).ok, true);
  assert.equal(cap.authorize('delete', 1).ok, false);
});
