// Concurrent writers: ten parallel inserts all land.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { insertOrder, listOrders, memoryDb } from '../store/orders-repo.ts';

test('concurrent inserts are all kept', async () => {
  const db = memoryDb();
  await Promise.all(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((s) => insertOrder(db, { orderId: `ord_${s}`, amountMinor: 1n })));
  assert.equal((await listOrders(db, 100)).length, 10);
});
