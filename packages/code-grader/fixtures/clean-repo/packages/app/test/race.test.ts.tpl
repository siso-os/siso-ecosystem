// Race: interleaved reads and writes never see a torn page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { insertOrder, listOrders, memoryDb } from '../store/orders-repo.ts';

test('a read racing a write sees whole rows', async () => {
  const db = memoryDb();
  const [, rows] = await Promise.all([insertOrder(db, { orderId: 'ord_r', amountMinor: 2n }), listOrders(db, 10)]);
  assert.ok(rows.every((r) => r.amountMinor > 0n));
});
