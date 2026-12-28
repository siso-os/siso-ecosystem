import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateDeadmanIndependence,
  isProviderBodyOk,
  parseRetryAfterMs,
  planOutboxDeliveries,
  type DeadmanConfig,
  type OutboxItem,
} from './delivery.core.ts';

const VALID_CONFIG: DeadmanConfig = {
  workerUrl: 'https://watcher.example.invalid/heartbeat',
  signingKeyPresent: true,
  heartbeatTimeoutSec: 120,
  alertChannelConfigured: true,
  sameHostAsPrimary: false,
};

test('evaluateDeadmanIndependence returns false when config is missing, incomplete, or colocated', () => {
  assert.equal(evaluateDeadmanIndependence(VALID_CONFIG).independent, true);
  assert.deepEqual(evaluateDeadmanIndependence(VALID_CONFIG).reasons, []);

  assert.equal(evaluateDeadmanIndependence(undefined).independent, false);
  assert.equal(evaluateDeadmanIndependence(null).independent, false);
  assert.equal(evaluateDeadmanIndependence({}).independent, false);
  assert.equal(evaluateDeadmanIndependence({ ...VALID_CONFIG, workerUrl: '' }).independent, false);
  assert.equal(evaluateDeadmanIndependence({ ...VALID_CONFIG, signingKeyPresent: false }).independent, false);
  assert.equal(evaluateDeadmanIndependence({ ...VALID_CONFIG, heartbeatTimeoutSec: 0 }).independent, false);
  assert.equal(evaluateDeadmanIndependence({ ...VALID_CONFIG, alertChannelConfigured: false }).independent, false);
  assert.equal(evaluateDeadmanIndependence({ ...VALID_CONFIG, sameHostAsPrimary: true }).independent, false);
});

test('parseRetryAfterMs honors delta-seconds and HTTP-date while clamping and rejecting bad headers', () => {
  const nowMs = Date.UTC(2026, 11, 27, 8, 0, 0);
  assert.equal(parseRetryAfterMs('120', nowMs), 120_000);
  assert.equal(parseRetryAfterMs(' 0 ', nowMs), 0);
  assert.equal(parseRetryAfterMs('999999', nowMs, 300_000), 300_000);
  assert.equal(parseRetryAfterMs('Sun, 27 Dec 2026 08:02:30 GMT', nowMs), 150_000);
  assert.equal(parseRetryAfterMs('Sun, 27 Dec 2026 07:59:00 GMT', nowMs), 0);
  assert.equal(parseRetryAfterMs('-5', nowMs), null);
  assert.equal(parseRetryAfterMs('not-a-date', nowMs), null);
  assert.equal(parseRetryAfterMs(undefined, nowMs), null);
  assert.equal(parseRetryAfterMs('', nowMs), null);
});

test('isProviderBodyOk rejects HTTP 2xx { ok: false }, malformed JSON objects, and non-2xx', () => {
  assert.equal(isProviderBodyOk(200, { ok: true }).ok, true);
  assert.equal(isProviderBodyOk(200, '{"ok":true}').ok, true);
  assert.equal(isProviderBodyOk(204, '').ok, true);
  assert.equal(isProviderBodyOk(200, { ok: false }).ok, false);
  assert.equal(isProviderBodyOk(200, { ok: false }).reason, 'provider-body-ok-false');
  assert.equal(isProviderBodyOk(201, '{"ok":false,"error":"rate_limited"}').ok, false);
  assert.equal(isProviderBodyOk(200, '{"ok":').reason, 'malformed-json-body');
  assert.equal(isProviderBodyOk(429, { ok: true }).ok, false);
  assert.equal(isProviderBodyOk(500, 'err').reason, 'http-500');
});

test('planOutboxDeliveries honors Retry-After, rejects 2xx ok:false, drops removed recipients, and tracks independence', () => {
  const nowMs = Date.UTC(2026, 11, 27, 8, 0, 0);
  const items: readonly OutboxItem[] = [
    { id: 'm1', recipient: 'oncall-primary', payload: 'alert', attempts: 0, nextAttemptAtMs: nowMs },
    { id: 'm2', recipient: 'oncall-primary', payload: 'alert', attempts: 0, nextAttemptAtMs: nowMs + 10_000 },
    {
      id: 'm3',
      recipient: 'oncall-primary',
      payload: 'alert',
      attempts: 1,
      nextAttemptAtMs: nowMs,
      lastAttempt: { httpStatus: 200, body: { ok: true } },
    },
    {
      id: 'm4',
      recipient: 'oncall-primary',
      payload: 'alert',
      attempts: 1,
      nextAttemptAtMs: nowMs,
      lastAttempt: { httpStatus: 200, body: '{"ok":false}', retryAfterHeader: '45' },
    },
    {
      id: 'm5',
      recipient: 'removed-recipient',
      payload: 'alert',
      attempts: 2,
      nextAttemptAtMs: nowMs,
      lastAttempt: { httpStatus: 503, body: 'down', retryAfterHeader: '120' },
    },
    {
      id: 'm6',
      recipient: 'oncall-primary',
      payload: 'alert',
      attempts: 5,
      nextAttemptAtMs: nowMs,
      lastAttempt: { httpStatus: 502, body: 'bad gateway' },
    },
    {
      id: 'm7',
      recipient: 'oncall-primary',
      payload: 'alert',
      attempts: 2,
      nextAttemptAtMs: nowMs,
      lastAttempt: { httpStatus: 429, body: 'slow down', retryAfterHeader: 'Sun, 27 Dec 2026 08:01:00 GMT' },
    },
  ];

  const plan = planOutboxDeliveries(items, ['oncall-primary'], VALID_CONFIG, nowMs);
  assert.equal(plan.independent, true);
  assert.deepEqual(plan.summary, {
    send: 1,
    defer: 1,
    delivered: 1,
    retry: 2,
    drop: 1,
    deadLetter: 1,
  });

  const m4 = plan.actions.find((a) => a.id === 'm4');
  assert.deepEqual(m4, {
    kind: 'retry',
    id: 'm4',
    recipient: 'oncall-primary',
    retryAtMs: nowMs + 45_000,
    usedRetryAfter: true,
    reason: 'provider-body-ok-false',
  });

  const m5 = plan.actions.find((a) => a.id === 'm5');
  assert.deepEqual(m5, {
    kind: 'drop',
    id: 'm5',
    recipient: 'removed-recipient',
    reason: 'recipient-removed',
  });

  const m6 = plan.actions.find((a) => a.id === 'm6');
  assert.deepEqual(m6, {
    kind: 'dead-letter',
    id: 'm6',
    recipient: 'oncall-primary',
    reason: 'http-502',
  });

  const m7 = plan.actions.find((a) => a.id === 'm7');
  assert.deepEqual(m7, {
    kind: 'retry',
    id: 'm7',
    recipient: 'oncall-primary',
    retryAtMs: nowMs + 60_000,
    usedRetryAfter: true,
    reason: 'http-429',
  });

  const missingCfg = planOutboxDeliveries(items, ['oncall-primary'], undefined, nowMs);
  assert.equal(missingCfg.independent, false);
  assert.deepEqual(missingCfg.independenceReasons, ['dead-man config missing']);
});
