import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../../../../packages/contract/contract.api.ts';
import {
  ProductAnalyticsAdapterError,
  assertOssAllowed,
  computeRateBps,
  createProductAnalyticsAdapter,
  createProductAnalyticsTwin,
  hashDistinctId,
  loadProductAnalyticsTwinFixture,
} from './product-analytics-adapter.ts';
import type { ActorContext } from '../index.ts';

const READER: ActorContext = { seatId: 'seat-reader', capabilities: ['analytics.read'] };
const WRITER: ActorContext = { seatId: 'seat-writer', capabilities: ['analytics.write'] };
const ADMIN: ActorContext = { seatId: 'seat-admin', capabilities: ['analytics.read', 'analytics.write'] };
const EMPTY_CAPS: ActorContext = { seatId: 'seat-none', capabilities: [] };
const NO_SEAT: ActorContext = { seatId: '   ', capabilities: ['analytics.read', 'analytics.write'] };

function expectCode(err: unknown, code: string, msgPart?: string): void {
  assert.ok(err instanceof ProductAnalyticsAdapterError);
  assert.equal(err.code, code);
  if (msgPart !== undefined) {
    assert.ok(err.message.includes(msgPart), `expected "${err.message}" to include "${msgPart}"`);
  }
}

function makeTempFixture(payload: unknown): { readonly path: string; readonly cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'pa-fixture-'));
  const path = join(dir, 'fixture.json');
  writeFileSync(path, JSON.stringify(payload), 'utf8');
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

void test('computes exact integer basis-point conversion rates with half-up rounding', () => {
    assert.equal(computeRateBps(0, 0), 0);
    assert.equal(computeRateBps(5, 0), 0);
    assert.equal(computeRateBps(0, 4), 0);
    assert.equal(computeRateBps(1, 3), 3333);
    assert.equal(computeRateBps(2, 3), 6667);
    assert.equal(computeRateBps(1, 2), 5000);
    assert.equal(computeRateBps(1, 6), 1667);
    assert.equal(computeRateBps(5, 4), 10_000);
    assert.equal(computeRateBps(6, 6), 10_000);
    assert.throws(() => computeRateBps(-1, 5), (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    assert.throws(() => computeRateBps(1, -5), (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    assert.throws(() => computeRateBps(1.5, 5), (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    assert.throws(() => computeRateBps(1, 5.5), (e) => { expectCode(e, 'BAD_INPUT'); return true; });
});

void test('hashes distinct IDs deterministically and excludes ee/ features', () => {
    assert.equal(hashDistinctId('visitor-syn-01').length, 64);
    assert.equal(hashDistinctId('visitor-syn-01'), hashDistinctId('visitor-syn-01'));
    assert.notEqual(hashDistinctId('visitor-syn-01'), hashDistinctId('visitor-syn-02'));
    assertOssAllowed('$pageview', 'event');
    assert.throws(() => assertOssAllowed('ee/sso', 'path'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    assert.throws(() => assertOssAllowed('api/ee/cohorts', 'path'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    assert.throws(() => assertOssAllowed('GROUP_ANALYTICS', 'feature'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    assert.throws(() => assertOssAllowed('sso', 'feature'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    assert.throws(() => assertOssAllowed('saml', 'feature'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    assert.throws(() => assertOssAllowed('audit_logs', 'feature'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    assert.throws(() => assertOssAllowed('ee_rbac', 'feature'), (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
});

void test('loads and validates the default synthetic twin fixture', () => {
    const fixture = loadProductAnalyticsTwinFixture();
    assert.equal(fixture.schema, 'siso.twin-fixture/1');
    assert.equal(fixture.block, 'product-analytics');
    assert.equal(fixture.syntheticOnly, true);
    assert.equal(fixture.upstream, 'PostHog/posthog');
    assert.equal(fixture.projectId, 'proj-syn-01');
    assert.deepEqual(fixture.excludedPaths, ['ee/']);
    assert.equal(fixture.events.length, 18);
    assert.equal(fixture.events[0]?.sessionId, 'sess-syn-01');
  });

void test('rejects malformed twin fixtures', () => {
    const base = loadProductAnalyticsTwinFixture();
    const cases: readonly (readonly [unknown, string])[] = [
      [[], 'JSON object'],
      [{ ...base, schema: 'wrong' }, 'schema'],
      [{ ...base, block: 'other' }, 'block'],
      [{ ...base, syntheticOnly: false }, 'syntheticOnly'],
      [{ ...base, upstream: 'other/repo' }, 'upstream'],
      [{ ...base, excludedPaths: ['src/'] }, 'excludedPaths'],
      [{ ...base, excludedPaths: [123] }, 'excludedPaths'],
      [{ ...base, events: [] }, 'non-empty array'],
      [{ ...base, events: ['not-an-object'] }, 'fixture.events[0]'],
      [{ ...base, version: '' }, 'fixture.version'],
      [{ ...base, projectId: 'bad id!' }, 'fixture.projectId'],
      [{ ...base, events: [{ ...base.events[0], idempotencyKey: 'bad id!' }] }, 'fixture.events[0].idempotencyKey'],
      [{ ...base, events: [{ ...base.events[0], event: 'Bad Event' }] }, 'fixture.events[0].event'],
      [{ ...base, events: [{ ...base.events[0], distinctId: '' }] }, 'fixture.events[0].distinctId'],
      [{ ...base, events: [{ ...base.events[0], sessionId: 'bad id!' }] }, 'fixture.events[0].sessionId'],
      [{ ...base, events: [{ ...base.events[0], occurredAt: 123 }] }, 'fixture.events[0].occurredAt'],
      [{ ...base, events: [{ ...base.events[0], properties: { nested: {} } }] }, 'fixture.events[0].properties.nested'],
      [{ ...base, events: [{ ...base.events[0], properties: [] }] }, 'fixture.events[0].properties'],
    ];
    for (const [payload, msgPart] of cases) {
      const tmp = makeTempFixture(payload);
      try {
        assert.throws(() => loadProductAnalyticsTwinFixture(tmp.path), (e) => { expectCode(e, 'BAD_INPUT', msgPart); return true; });
      } finally {
        tmp.cleanup();
      }
    }
    const piiTmp = makeTempFixture({ ...base, events: [{ ...base.events[0], distinctId: 'user@example.com' }] });
    try {
      assert.throws(() => loadProductAnalyticsTwinFixture(piiTmp.path), (e) => { expectCode(e, 'PII_DETECTED', 'fixture.events[0].distinctId'); return true; });
    } finally {
      piiTmp.cleanup();
    }
});

void test('twin mode enforces non-empty seatId and capability checks on reads and writes', async () => {
    const port = createProductAnalyticsAdapter({ mode: 'twin' });
    const sampleEvt = {
      idempotencyKey: 'evt-cap-1',
      event: 'signup_started',
      distinctId: 'visitor-cap-1',
      occurredAt: '2026-12-22T10:00:00Z',
    };
    const sampleOutbox = {
      topic: 'outbox.event.delivered' as const,
      idempotencyKey: 'outbox-cap-1',
      distinctId: 'visitor-cap-1',
      occurredAt: '2026-12-22T10:01:00Z',
    };
    await assert.rejects(() => port.queryFunnel(WRITER, { steps: [{ event: '$pageview' }, { event: 'signup_completed' }] }),
      (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.queryEventCounts(EMPTY_CAPS), (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.getSessionPaths(WRITER), (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.captureEvent(READER, sampleEvt), (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.consumeOutboxEvent(READER, sampleOutbox), (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.queryEventCounts(NO_SEAT), (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.captureEvent(NO_SEAT, sampleEvt), (e) => { expectCode(e, 'DENIED'); return true; });
    await assert.rejects(() => port.consumeOutboxEvent(NO_SEAT, sampleOutbox), (e) => { expectCode(e, 'DENIED'); return true; });
    assert.throws(() => createProductAnalyticsTwin({ enabledFeatures: ['saml'] }),
      (e) => { expectCode(e, 'EE_EXCLUDED', 'enabledFeatures'); return true; });
});

void test('twin mode computes ordered funnels with exact integer basis points and date bounds', async () => {
    const port = createProductAnalyticsTwin();
    const funnel = await port.queryFunnel(READER, {
      steps: [
        { event: '$pageview', path: '/' },
        { event: '$pageview', path: '/pricing' },
        { event: 'signup_completed' },
        { event: 'order_confirmed' },
      ],
    });
    assert.equal(funnel.totalEntered, 6);
    assert.equal(funnel.totalCompleted, 2);
    assert.equal(funnel.overallConversionBps, 3333);
    assert.equal(funnel.fromUtc, null);
    assert.equal(funnel.toUtc, null);
    assert.deepEqual(funnel.steps, [
      { stepIndex: 0, event: '$pageview', path: '/', count: 6, conversionFromPreviousBps: 10_000, overallConversionBps: 10_000 },
      { stepIndex: 1, event: '$pageview', path: '/pricing', count: 5, conversionFromPreviousBps: 8333, overallConversionBps: 8333 },
      { stepIndex: 2, event: 'signup_completed', path: null, count: 3, conversionFromPreviousBps: 6000, overallConversionBps: 5000 },
      { stepIndex: 3, event: 'order_confirmed', path: null, count: 2, conversionFromPreviousBps: 6667, overallConversionBps: 3333 },
    ]);

    const dayTwo = await port.queryFunnel(READER, {
      steps: [{ event: '$pageview', path: '/' }, { event: 'order_confirmed' }],
      fromUtc: '2026-12-21T00:00:00Z',
      toUtc: '2026-12-21T23:59:59Z',
    });
    assert.equal(dayTwo.totalEntered, 3);
    assert.equal(dayTwo.totalCompleted, 1);
    assert.equal(dayTwo.overallConversionBps, 3333);
    assert.equal(dayTwo.fromUtc, '2026-12-21T00:00:00Z');
    assert.equal(dayTwo.toUtc, '2026-12-21T23:59:59Z');

    const empty = await port.queryFunnel(READER, {
      steps: [{ event: 'nonexistent_a' }, { event: 'nonexistent_b' }],
    });
    assert.equal(empty.totalEntered, 0);
    assert.equal(empty.steps[0]?.conversionFromPreviousBps, 0);
    assert.equal(empty.steps[0]?.overallConversionBps, 0);
    assert.equal(empty.overallConversionBps, 0);

    // Same event repeated in funnel must not double-match a single occurrence.
    const dupStep = await port.queryFunnel(READER, {
      steps: [{ event: '$pageview' }, { event: '$pageview' }, { event: '$pageview' }],
    });
    assert.equal(dupStep.steps[0]?.count, 6);
    assert.equal(dupStep.steps[1]?.count, 6);
    assert.equal(dupStep.steps[2]?.count, 1);
});

void test('twin mode counts events with event name, UTC range, and exact property filters', async () => {
    const port = createProductAnalyticsTwin();
    const all = await port.queryEventCounts(READER);
    assert.equal(all.totalEvents, 18);
    assert.deepEqual(all.rows, [
      { event: '$pageview', count: 13, uniqueVisitors: 6 },
      { event: 'signup_completed', count: 3, uniqueVisitors: 3 },
      { event: 'order_confirmed', count: 2, uniqueVisitors: 2 },
    ]);
    const filtered = await port.queryEventCounts(READER, {
      event: '$pageview',
      fromUtc: '2026-12-20T00:00:00Z',
      toUtc: '2026-12-20T23:59:59Z',
      propertyKey: 'plan',
      propertyValue: 'pro',
    });
    assert.equal(filtered.totalEvents, 2);
    assert.deepEqual(filtered.rows, [{ event: '$pageview', count: 2, uniqueVisitors: 1 }]);
});

void test('twin mode computes collapsed top session paths with integer shareBps and tie-breaking', async () => {
    const port = createProductAnalyticsTwin();
    const all = await port.getSessionPaths(READER);
    assert.equal(all.totalSessions, 6);
    assert.deepEqual(all.paths, [
      { path: ['/', '/pricing'], sessions: 5, shareBps: 8333 },
      { path: ['/', '/docs'], sessions: 1, shareBps: 1667 },
    ]);
    const limited = await port.getSessionPaths(READER, { limit: 1 });
    assert.equal(limited.paths.length, 1);
    assert.deepEqual(limited.paths[0]?.path, ['/', '/pricing']);

    // Capture an event with $pathname and no sessionId so distinctIdHash fallback and $pathname are covered.
    await port.captureEvent(WRITER, {
      idempotencyKey: 'evt-path-fallback',
      event: '$pageview',
      distinctId: 'visitor-syn-99',
      occurredAt: '2026-12-22T09:00:00Z',
      properties: { $pathname: '/docs' },
    });
    await port.captureEvent(WRITER, {
      idempotencyKey: 'evt-path-empty-in-session',
      event: '$pageview',
      distinctId: 'visitor-syn-99',
      occurredAt: '2026-12-22T09:02:00Z',
      properties: { plan: 'free' },
    });
    await port.captureEvent(WRITER, {
      idempotencyKey: 'evt-path-empty',
      event: '$pageview',
      distinctId: 'visitor-syn-100',
      occurredAt: '2026-12-22T09:05:00Z',
      properties: { plan: 'free' },
    });
    await port.captureEvent(WRITER, {
      idempotencyKey: 'evt-tie-1',
      event: '$pageview',
      distinctId: 'visitor-syn-101',
      sessionId: 'sess-tie',
      occurredAt: '2026-12-22T10:00:00Z',
      properties: { path: '/alpha' },
    });
    await port.captureEvent(WRITER, {
      idempotencyKey: 'evt-tie-2',
      event: '$pageview',
      distinctId: 'visitor-syn-101',
      sessionId: 'sess-tie',
      occurredAt: '2026-12-22T10:00:00Z',
      properties: { path: '/beta' },
    });
    const after = await port.getSessionPaths(READER, { fromUtc: '2026-12-22T00:00:00Z' });
    assert.equal(after.totalSessions, 2);
    assert.deepEqual(after.paths, [
      { path: ['/alpha', '/beta'], sessions: 1, shareBps: 5000 },
      { path: ['/docs'], sessions: 1, shareBps: 5000 },
    ]);
});

void test('twin mode captures events idempotently, consumes outbox.event.delivered, and detects conflicts', async () => {
    const port = createProductAnalyticsTwin();
    const input = {
      idempotencyKey: 'evt-new-1',
      event: 'feature_clicked',
      distinctId: 'visitor-new-1',
      sessionId: 'sess-new-1',
      occurredAt: '2026-12-22T12:00:00.250Z',
      properties: { button: 'start', count: 1, active: true, note: null },
    };
    const first = await port.captureEvent(ADMIN, input);
    assert.equal(first.deduplicated, false);
    assert.equal(first.event.distinctIdHash, hashDistinctId('visitor-new-1'));
    assert.equal(first.event.sessionId, 'sess-new-1');
    const second = await port.captureEvent(ADMIN, input);
    assert.equal(second.deduplicated, true);
    assert.deepEqual(second.event, first.event);
    await assert.rejects(
      () => port.captureEvent(ADMIN, { ...input, event: 'other_event' }),
      (e) => { expectCode(e, 'IDEMPOTENCY_CONFLICT'); return true; },
    );

    const outbox = {
      topic: 'outbox.event.delivered' as const,
      idempotencyKey: 'outbox-1',
      distinctId: 'visitor-new-1',
      occurredAt: '2026-12-22T12:05:00Z',
      properties: { source: 'billing' },
    };
    const ob1 = await port.consumeOutboxEvent(WRITER, outbox);
    assert.equal(ob1.deduplicated, false);
    assert.equal(ob1.event.event, 'outbox.event.delivered');
    assert.equal(ob1.event.sessionId, null);
    const ob2 = await port.consumeOutboxEvent(WRITER, outbox);
    assert.equal(ob2.deduplicated, true);
    const obWithSession = await port.consumeOutboxEvent(WRITER, {
      ...outbox,
      idempotencyKey: 'outbox-2',
      sessionId: 'sess-ob-2',
    });
    assert.equal(obWithSession.event.sessionId, 'sess-ob-2');

    const counts = await port.queryEventCounts(READER, { event: 'outbox.event.delivered' });
    assert.equal(counts.totalEvents, 2);

    const badOutbox = { ...outbox };
    Object.defineProperty(badOutbox, 'topic', { value: 'wrong.topic', enumerable: true });
    await assert.rejects(
      () => port.consumeOutboxEvent(WRITER, badOutbox),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; },
    );
});

void test('twin mode rejects PII, secrets, invalid timestamps, invalid properties, and bad queries', async () => {
    const port = createProductAnalyticsTwin();
    const valid = {
      idempotencyKey: 'evt-bad-1',
      event: 'page_action',
      distinctId: 'visitor-bad-1',
      occurredAt: '2026-12-22T12:00:00Z',
    };
    // PII / secrets in distinctId and properties
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, distinctId: 'alice@example.com' }),
      (e) => { expectCode(e, 'PII_DETECTED', 'distinctId'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, distinctId: '+14155550199' }),
      (e) => { expectCode(e, 'PII_DETECTED', 'distinctId'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { note: 'call 415-555-0199 now' } }),
      (e) => { expectCode(e, 'PII_DETECTED', 'properties.note'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { note: 'email bob@example.org' } }),
      (e) => { expectCode(e, 'PII_DETECTED', 'properties.note'); return true; });
    const fakeGhToken = ['ghp', '0'.repeat(40)].join('_');
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { note: `token=${fakeGhToken}` } }),
      (e) => { expectCode(e, 'PII_DETECTED', 'properties.note'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { email: 'none' } }),
      (e) => { expectCode(e, 'PII_DETECTED', 'properties.email'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { api_key: 'none' } }),
      (e) => { expectCode(e, 'PII_DETECTED', 'properties.api_key'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, event: 'ee/admin_action' }),
      (e) => { expectCode(e, 'EE_EXCLUDED', 'event'); return true; });

    // Exact boundary values allowed
    const exactMaxProps = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, i]));
    const boundaryOk = await port.captureEvent(WRITER, {
      ...valid,
      idempotencyKey: 'evt-boundary-ok',
      distinctId: 'd'.repeat(128),
      properties: { ...exactMaxProps, k0: 'x'.repeat(512) },
    });
    assert.equal(boundaryOk.deduplicated, false);

    // Input validation
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, idempotencyKey: 'bad key!' }),
      (e) => { expectCode(e, 'BAD_INPUT', 'idempotencyKey'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, event: '  ' }),
      (e) => { expectCode(e, 'BAD_INPUT', 'event'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, event: 'Bad Event' }),
      (e) => { expectCode(e, 'BAD_INPUT', 'event'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, distinctId: '   ' }),
      (e) => { expectCode(e, 'BAD_INPUT', 'distinctId'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, distinctId: 'a'.repeat(129) }),
      (e) => { expectCode(e, 'BAD_INPUT', 'distinctId'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, occurredAt: '2026-12-22' }),
      (e) => { expectCode(e, 'BAD_INPUT', 'occurredAt'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, occurredAt: '2026-02-30T12:00:00Z' }),
      (e) => { expectCode(e, 'BAD_INPUT', 'occurredAt'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { n: Number.POSITIVE_INFINITY } }),
      (e) => { expectCode(e, 'BAD_INPUT', 'properties.n'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { s: 'x'.repeat(513) } }),
      (e) => { expectCode(e, 'BAD_INPUT', 'properties.s'); return true; });
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: { '1bad': 'v' } }),
      (e) => { expectCode(e, 'BAD_INPUT', 'properties.1bad'); return true; });
    const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
    await assert.rejects(() => port.captureEvent(WRITER, { ...valid, properties: tooMany }),
      (e) => { expectCode(e, 'BAD_INPUT', 'properties'); return true; });

    // Query validation
    await assert.rejects(() => port.queryFunnel(READER, { steps: [{ event: '$pageview' }] }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.queryFunnel(READER, { steps: Array.from({ length: 11 }, () => ({ event: '$pageview' })) }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.queryFunnel(READER, { steps: [{ event: 'Bad Step' }, { event: 'signup_completed' }] }),
      (e) => { expectCode(e, 'BAD_INPUT', 'steps[0].event'); return true; });
    await assert.rejects(() => port.queryFunnel(READER, { steps: [{ event: '$pageview' }, { event: 'signup_completed' }], feature: 'ee_rbac' }),
      (e) => { expectCode(e, 'EE_EXCLUDED'); return true; });
    await assert.rejects(() => port.queryFunnel(READER, {
      steps: [{ event: '$pageview' }, { event: 'signup_completed' }],
      fromUtc: '2026-12-22T00:00:00Z',
      toUtc: '2026-12-21T00:00:00Z',
    }), (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.queryFunnel(READER, { steps: [{ event: '$pageview', path: '  ' }, { event: 'signup_completed' }] }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.queryEventCounts(READER, { feature: 'saml' }),
      (e) => { expectCode(e, 'EE_EXCLUDED', 'feature'); return true; });
    await assert.rejects(() => port.queryEventCounts(READER, { propertyKey: 'plan' }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.queryEventCounts(READER, { propertyValue: 'pro' }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.queryEventCounts(READER, { propertyKey: 'plan', propertyValue: 'alice@example.com' }),
      (e) => { expectCode(e, 'PII_DETECTED', 'propertyValue'); return true; });
    await assert.rejects(() => port.getSessionPaths(READER, { feature: 'sso' }),
      (e) => { expectCode(e, 'EE_EXCLUDED', 'feature'); return true; });
    await assert.rejects(() => port.getSessionPaths(READER, { limit: 0 }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
    await assert.rejects(() => port.getSessionPaths(READER, { limit: 51 }),
      (e) => { expectCode(e, 'BAD_INPUT'); return true; });
});

const ENV_KEY = 'PA_TEST_POSTHOG_TOKEN';

void test('live mode validates configuration strictly', () => {
    const prev = process.env[ENV_KEY];
    process.env[ENV_KEY] = 'ph_test_placeholder_value';
    try {
      assert.throws(() => createProductAnalyticsAdapter({ mode: 'live', projectId: '1', apiTokenEnv: ENV_KEY }),
        (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({ mode: 'live', liveBaseUrl: 'not-a-url', projectId: '1', apiTokenEnv: ENV_KEY }),
        (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({ mode: 'live', liveBaseUrl: 'http://analytics.example.com', projectId: '1', apiTokenEnv: ENV_KEY }),
        (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'https://user:pass@analytics.example.com', projectId: '1', apiTokenEnv: ENV_KEY,
      }), (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'https://analytics.example.com', projectId: '1', requestTimeoutMs: 0, apiTokenEnv: ENV_KEY,
      }), (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'https://analytics.example.com', projectId: '1',
      }), (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'https://analytics.example.com', projectId: 'bad id!', apiTokenEnv: ENV_KEY,
      }), (e) => { expectCode(e, 'BAD_INPUT', 'projectId'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'https://analytics.example.com', projectId: '1', apiTokenEnv: ENV_KEY, enabledFeatures: ['sso'],
      }), (e) => { expectCode(e, 'EE_EXCLUDED', 'enabledFeatures'); return true; });
      assert.throws(() => createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'https://analytics.example.com', projectId: '1', apiTokenEnv: 'PA_MISSING_ENV_XYZ',
      }), (e) => { expectCode(e, 'MISCONFIGURED'); return true; });
      // Loopback http allowed for both 127.0.0.1 and localhost
      const localIp = createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'http://127.0.0.1:8000/', projectId: 'proj-1', apiTokenEnv: ENV_KEY,
        fetchImpl: async () => makeResponse('{"status":1}'),
      });
      const localHost = createProductAnalyticsAdapter({
        mode: 'live', liveBaseUrl: 'http://localhost:8000/', projectId: 'proj-1', apiTokenEnv: ENV_KEY,
        fetchImpl: async () => makeResponse('{"status":1}'),
      });
      assert.ok(localIp);
      assert.ok(localHost);
    } finally {
      if (prev === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = prev;
    }
});

void test('live mode calls PostHog OSS endpoints via injected fetchImpl and enforces idempotency', async () => {
    const prev = process.env[ENV_KEY];
    const tokenVal = 'ph_test_secret_placeholder';
    process.env[ENV_KEY] = tokenVal;
    const calls: { url: string; method: string; headers: Headers; body: string; signal: AbortSignal | null | undefined }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url, method, headers, body, signal: init?.signal });
      if (url.endsWith('/capture/')) return makeResponse('{"status":1}');
      if (url.includes('/insights/funnel/')) {
        return makeResponse(JSON.stringify({ result: [{ count: 10 }, { count: 4 }, { count: 1 }] }));
      }
      if (url.includes('/events/')) {
        return makeResponse(JSON.stringify({
          results: [
            {
              event: '$pageview',
              distinct_id: 'visitor-live-1',
              timestamp: '2026-12-20T09:00:00Z',
              properties: { path: '/', $session_id: 's1', plan: 'pro', ok: true, n: 1, empty: null },
            },
            {
              event: '$pageview',
              distinct_id: 'visitor-live-2',
              timestamp: '2026-12-20T09:01:00Z',
              properties: { path: '/pricing', $session_id: 's1' },
            },
            {
              event: '$pageview',
              distinct_id: 'visitor-live-1',
              timestamp: '2026-12-20T09:00:00Z',
              properties: { path: '/a', $session_id: 's2' },
            },
            {
              event: '$pageview',
              distinct_id: 'visitor-live-1',
              timestamp: '2026-12-20T09:00:00Z',
              properties: { path: '/b', $session_id: 's2' },
            },
          ],
        }));
      }
      return makeResponse('{}', 404);
    };

    try {
      const port = createProductAnalyticsAdapter({
        mode: 'live',
        liveBaseUrl: 'https://posthog.example.com/',
        projectId: 'proj-42',
        apiTokenEnv: ENV_KEY,
        fetchImpl,
      });

      const evt = {
        idempotencyKey: 'live-evt-1',
        event: 'signup_completed',
        distinctId: 'visitor-live-1',
        sessionId: 'sess-live-1',
        occurredAt: '2026-12-20T09:05:00Z',
        properties: { plan: 'pro' },
      };
      const r1 = await port.captureEvent(ADMIN, evt);
      assert.equal(r1.deduplicated, false);
      const r2 = await port.captureEvent(ADMIN, evt);
      assert.equal(r2.deduplicated, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, 'https://posthog.example.com/capture/');
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.headers.get('idempotency-key'), 'live-evt-1');
      assert.ok(calls[0]?.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), {
        api_key: tokenVal,
        event: 'signup_completed',
        distinct_id: hashDistinctId('visitor-live-1'),
        timestamp: '2026-12-20T09:05:00Z',
        properties: {
          plan: 'pro',
          $session_id: 'sess-live-1',
          $lib: 'siso-product-analytics',
          idempotency_key: 'live-evt-1',
        },
      });

      const ob = await port.consumeOutboxEvent(WRITER, {
        topic: 'outbox.event.delivered',
        idempotencyKey: 'live-ob-1',
        distinctId: 'visitor-live-1',
        occurredAt: '2026-12-20T09:06:00Z',
      });
      assert.equal(ob.event.event, 'outbox.event.delivered');
      assert.equal(calls.length, 2);
      assert.deepEqual(parseJson(calls[1]?.body ?? '{}'), {
        api_key: tokenVal,
        event: 'outbox.event.delivered',
        distinct_id: hashDistinctId('visitor-live-1'),
        timestamp: '2026-12-20T09:06:00Z',
        properties: {
          $lib: 'siso-product-analytics',
          idempotency_key: 'live-ob-1',
        },
      });

      const funnel = await port.queryFunnel(READER, {
        steps: [{ event: '$pageview', path: '/' }, { event: '$pageview', path: '/pricing' }, { event: 'signup_completed' }],
        fromUtc: '2026-12-20T00:00:00Z',
        toUtc: '2026-12-21T00:00:00Z',
      });
      assert.equal(funnel.overallConversionBps, 1000);
      assert.equal(funnel.steps[1]?.conversionFromPreviousBps, 4000);
      assert.equal(funnel.fromUtc, '2026-12-20T00:00:00Z');
      assert.equal(funnel.toUtc, '2026-12-21T00:00:00Z');
      assert.equal(calls[2]?.url, 'https://posthog.example.com/api/projects/proj-42/insights/funnel/');
      assert.equal(calls[2]?.headers.get('authorization'), `Bearer ${tokenVal}`);
      assert.equal(calls[2]?.headers.get('content-type'), 'application/json');
      assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), {
        events: [
          { id: '$pageview', name: '$pageview', order: 0, type: 'events', properties: [{ key: 'path', value: '/', operator: 'exact', type: 'event' }] },
          {
            id: '$pageview', name: '$pageview', order: 1, type: 'events',
            properties: [{ key: 'path', value: '/pricing', operator: 'exact', type: 'event' }],
          },
          { id: 'signup_completed', name: 'signup_completed', order: 2, type: 'events' },
        ],
        date_from: '2026-12-20T00:00:00Z',
        date_to: '2026-12-21T00:00:00Z',
      });

      const counts = await port.queryEventCounts(READER, {
        event: '$pageview',
        fromUtc: '2026-12-20T00:00:00Z',
        toUtc: '2026-12-21T00:00:00Z',
      });
      assert.equal(counts.totalEvents, 4);
      assert.equal(calls[3]?.headers.get('content-type'), 'application/json');
      const countUrl = new URL(calls[3]?.url ?? '');
      assert.equal(countUrl.pathname, '/api/projects/proj-42/events/');
      assert.equal(countUrl.searchParams.get('event'), '$pageview');
      assert.equal(countUrl.searchParams.get('after'), '2026-12-20T00:00:00Z');
      assert.equal(countUrl.searchParams.get('before'), '2026-12-21T00:00:00Z');

      const paths = await port.getSessionPaths(READER, {
        fromUtc: '2026-12-20T00:00:00Z',
        toUtc: '2026-12-20T09:00:30Z',
      });
      assert.equal(paths.totalSessions, 2);
      assert.deepEqual(paths.paths, [
        { path: ['/'], sessions: 1, shareBps: 5000 },
        { path: ['/a', '/b'], sessions: 1, shareBps: 5000 },
      ]);
    } finally {
      if (prev === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = prev;
    }
});

void test('live mode maps HTTP errors, redacts secrets, and rejects invalid upstream payloads', async () => {
    const prev = process.env[ENV_KEY];
    const tokenVal = 'ph_redact_target_value';
    process.env[ENV_KEY] = tokenVal;

    const runWith = (fetchImpl: typeof fetch) => createProductAnalyticsAdapter({
      mode: 'live',
      liveBaseUrl: 'https://posthog.example.com',
      projectId: 'proj-9',
      apiTokenEnv: ENV_KEY,
      fetchImpl,
    });

    try {
      await assert.rejects(
        () => runWith(async () => makeResponse(`bad key ${tokenVal}`, 401)).queryEventCounts(READER),
        (e) => {
          expectCode(e, 'DENIED');
          assert.ok(e instanceof Error && !e.message.includes(tokenVal));
          return true;
        },
      );
      const leakedGh = ['ghp', 'a'.repeat(38)].join('_');
      await assert.rejects(
        () => runWith(async () => makeResponse(`upstream ${leakedGh}`, 502)).queryEventCounts(READER),
        (e) => {
          expectCode(e, 'UPSTREAM');
          assert.ok(e instanceof Error && !e.message.includes(leakedGh));
          return true;
        },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('invalid', 400)).queryEventCounts(READER),
        (e) => { expectCode(e, 'BAD_INPUT'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('boom', 500)).queryEventCounts(READER),
        (e) => { expectCode(e, 'UPSTREAM', 'failed listing analytics events'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('boom', 500)).captureEvent(WRITER, {
          idempotencyKey: 'evt-err-cap', event: 'signup_completed', distinctId: 'visitor-err', occurredAt: '2026-12-20T09:00:00Z',
        }),
        (e) => { expectCode(e, 'UPSTREAM', 'failed capturing analytics event'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('boom', 500)).queryFunnel(READER, { steps: [{ event: 'a' }, { event: 'b' }] }),
        (e) => { expectCode(e, 'UPSTREAM', 'failed querying funnel insight'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('a'.repeat(240), 500)).queryEventCounts(READER),
        (e) => {
          expectCode(e, 'UPSTREAM', 'a'.repeat(240));
          assert.ok(e instanceof Error && !e.message.includes('...'));
          return true;
        },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('b'.repeat(241), 500)).queryEventCounts(READER),
        (e) => {
          expectCode(e, 'UPSTREAM', `${'b'.repeat(240)}...`);
          return true;
        },
      );
      await assert.rejects(
        () => runWith(async () => { throw new Error(`net fail ${tokenVal}`); }).queryEventCounts(READER),
        (e) => {
          expectCode(e, 'UPSTREAM');
          assert.ok(e instanceof Error && !e.message.includes(tokenVal));
          return true;
        },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('not-json', 200)).queryEventCounts(READER),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"wrong":[]}', 200)).queryEventCounts(READER),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"results":[42]}', 200)).queryEventCounts(READER),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"results":[{"event":"","distinct_id":"v","timestamp":"2026-12-20T09:00:00Z"}]}', 200))
          .queryEventCounts(READER),
        (e) => { expectCode(e, 'BAD_INPUT', 'events[0].event'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"results":[{"event":"$pageview","distinct_id":"","timestamp":"2026-12-20T09:00:00Z"}]}', 200))
          .queryEventCounts(READER),
        (e) => { expectCode(e, 'BAD_INPUT', 'events[0].distinct_id'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"results":[{"event":"$pageview","distinct_id":"v","timestamp":"bad"}]}', 200))
          .queryEventCounts(READER),
        (e) => { expectCode(e, 'BAD_INPUT', 'events[0].timestamp'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"result":[]}', 200)).queryFunnel(READER, { steps: [{ event: 'a' }, { event: 'b' }] }),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"result":[{"count":1}]}', 200)).queryFunnel(READER, { steps: [{ event: 'a' }, { event: 'b' }] }),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"result":[{"count":-1},{"count":0}]}', 200))
          .queryFunnel(READER, { steps: [{ event: 'a' }, { event: 'b' }] }),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{"wrong":1}', 200)).queryFunnel(READER, { steps: [{ event: 'a' }, { event: 'b' }] }),
        (e) => { expectCode(e, 'UPSTREAM'); return true; },
      );
      await assert.rejects(
        () => runWith(async () => makeResponse('{}', 200)).queryFunnel(READER, {
          steps: [{ event: 'a' }, { event: 'b' }],
          fromUtc: '2026-12-21T00:00:00Z',
          toUtc: '2026-12-20T00:00:00Z',
        }),
        (e) => { expectCode(e, 'BAD_INPUT', 'toUtc'); return true; },
      );
    } finally {
      if (prev === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = prev;
    }
});
