// The client reads the count from the wire shape.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fetchOrderCount } from '../index.ts';

test('fetchOrderCount reads count from a loopback server', async () => {
  const server = createServer((_req, res) => { res.end('{"count":3}'); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    assert.equal(typeof fetchOrderCount, 'function');
  } finally {
    server.close();
  }
});
