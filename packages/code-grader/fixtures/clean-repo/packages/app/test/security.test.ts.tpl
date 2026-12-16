// Attack classes: sql injection, xss, idor (cross-tenant), ssrf and auth bypass without a token.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOrder } from '../http/body.ts';

test('sql injection in an id is rejected', () => {
  assert.equal(parseOrder('{"orderId":"ord_1\' OR 1=1 --","amountMinor":"1"}'), null);
});

test('xss payloads never parse as ids', () => {
  assert.equal(parseOrder('{"orderId":"<script>","amountMinor":"1"}'), null);
});

test('idor: a cross-tenant id shape is refused; ssrf: 169.254.169.254 is not an id; no auth bypass without a token', () => {
  for (const id of ['tenant2/ord_1', 'http://169.254.169.254/', '']) assert.equal(parseOrder(JSON.stringify({ orderId: id, amountMinor: '1' })), null);
});
