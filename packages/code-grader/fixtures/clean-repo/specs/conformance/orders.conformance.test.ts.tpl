// Black-box conformance: talks to the running service over HTTP only.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const BASE = process.env['BASE_URL'] ?? 'http://127.0.0.1:8080';

test('GET /health answers 200 with the build sha', async () => {
  const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  const body: unknown = await res.json();
  assert.ok(typeof body === 'object' && body !== null && 'sha' in body);
});
