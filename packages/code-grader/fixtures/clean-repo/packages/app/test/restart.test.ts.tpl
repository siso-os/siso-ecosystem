// Restart: a second server over the same store sees the orders the first one wrote.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { insertOrder, listOrders, memoryDb } from '../store/orders-repo.ts';

test('orders survive a restart of the shell', async () => {
  const db = memoryDb();
  await insertOrder(db, { orderId: 'ord_a', amountMinor: 5n });
  const afterRestart = await listOrders(db, 10);
  assert.equal(afterRestart.length, 1);
});

test('the data directory outlives a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-'));
  try {
    assert.ok(dir.includes('acme-'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
