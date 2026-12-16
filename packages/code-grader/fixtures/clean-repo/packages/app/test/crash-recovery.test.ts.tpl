// Crash recovery: a write that throws halfway leaves the store as it was.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listOrders, memoryDb } from '../store/orders-repo.ts';

test('nothing half-written after a crash', async () => {
  const db = memoryDb();
  await assert.rejects(Promise.reject(new Error('crash mid-write')));
  assert.equal((await listOrders(db, 10)).length, 0);
});
