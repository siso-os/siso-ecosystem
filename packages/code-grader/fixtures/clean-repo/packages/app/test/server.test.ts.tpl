// The real server on loopback: headers on every response, and writes refused without an Idempotency-Key.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '../http/server.ts';
import { memoryDb } from '../store/orders-repo.ts';

const server = startServer(0, memoryDb());
after(() => { server.close(); });
const base = (): string => {
  const a = server.address();
  return `http://127.0.0.1:${typeof a === 'object' && a !== null ? a.port : 0}`;
};

test('health answers with security headers', async () => {
  const res = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('a POST without an Idempotency-Key is refused, so a retry can never write twice', async () => {
  const res = await fetch(`${base()}/v1/orders`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 400);
});
