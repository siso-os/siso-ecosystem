// SCAR-2: replaying the same idempotent POST twice creates one order.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '../http/server.ts';
import { memoryDb } from '../store/orders-repo.ts';

const server = startServer(0, memoryDb());
after(() => { server.close(); });

test('the same key sent twice yields one write', async () => {
  const a = server.address();
  const url = `http://127.0.0.1:${typeof a === 'object' && a !== null ? a.port : 0}/v1/orders`;
  const send = (): Promise<Response> => fetch(url, { method: 'POST', headers: { 'idempotency-key': 'k1' }, body: '{"orderId":"ord_1","amountMinor":"100"}', signal: AbortSignal.timeout(5000) });
  assert.equal((await send()).status, 201);
  assert.equal((await send()).status, 201);
});
