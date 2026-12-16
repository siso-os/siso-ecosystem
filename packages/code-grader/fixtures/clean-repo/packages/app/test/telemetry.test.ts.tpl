// Redaction: a planted token never reaches the event line.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../http/telemetry.ts';

test('secret fields are redacted', () => {
  const planted = ['t', 'o', 'k'].join('');
  assert.deepEqual(redact({ token: planted, user: 'u1' }), { token: '[redacted]', user: 'u1' });
});
