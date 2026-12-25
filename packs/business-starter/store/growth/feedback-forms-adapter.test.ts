// Tests for feedback-forms Bedrock Software Store block (twin & live Formbricks REST wire adapter).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_FEEDBACK_FIXTURE,
  FeedbackFormsError,
  classifyNpsRating,
  createFeedbackFormsAdapter,
  createFeedbackFormsTwin,
  loadFeedbackFormsTwinFixture,
  summarizeNps,
  type FeedbackOutboxEvent,
  type Survey,
  type SurveyResponse,
} from './feedback-forms-adapter.ts';

const READER = { seatId: 'seat-read', capabilities: ['surveys.read'] };
const WRITER = { seatId: 'seat-write', capabilities: ['surveys.read', 'surveys.write'] };
const NONE = { seatId: 'seat-none', capabilities: [] };

const hasCode = (code: string, match?: RegExp) => (err: unknown): boolean =>
  err instanceof FeedbackFormsError
  && err.name === 'FeedbackFormsError'
  && err.code === code
  && (match === undefined || match.test(err.message));

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function makeResp(rating: number, id = 'r-1'): SurveyResponse {
  return {
    id,
    surveyId: 'survey-1',
    respondentRef: 'contact-syn-99',
    npsRating: rating,
    comment: '',
    triggerEventId: null,
    createdAt: '2026-12-10T10:00:00Z',
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('fixture loader validates twins/feedback-forms/fixture.json and rejects malformed fixtures', (t) => {
  const loaded = loadFeedbackFormsTwinFixture();
  assert.equal(loaded.schema, 'siso.twin-fixture/1');
  assert.equal(loaded.block, 'feedback-forms');
  assert.equal(loaded.syntheticOnly, true);
  assert.equal(loaded.upstreamOss, 'formbricks/formbricks');
  assert.equal(loaded.surveys.length, 2);
  assert.equal(loaded.responses.length, 3);
  assert.deepEqual(loaded, DEFAULT_FEEDBACK_FIXTURE);

  const dir = mkdtempSync(join(tmpdir(), 'fb-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, val: unknown): string => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(val));
    return file;
  };

  assert.throws(() => loadFeedbackFormsTwinFixture(write('arr.json', [])), hasCode('BAD_INPUT'));
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('bad-schema.json', { ...loaded, schema: 'wrong/1' })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('bad-block.json', { ...loaded, block: 'crm' })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('not-syn.json', { ...loaded, syntheticOnly: false })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('bad-oss.json', { ...loaded, upstreamOss: 'other/repo' })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('no-surveys.json', { ...loaded, surveys: 'bad' })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('no-responses.json', { ...loaded, responses: {} })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('bad-survey.json', { ...loaded, surveys: ['x'] })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(write('bad-resp.json', { ...loaded, responses: [null] })),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('bad-rating-type.json', { ...loaded, responses: [{ ...loaded.responses[0], npsRating: '10' }] }),
    ),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('bad-rating-range.json', { ...loaded, responses: [{ ...loaded.responses[0], npsRating: 11 }] }),
    ),
    hasCode('BAD_INPUT', /0\.\.10/),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('bad-comment.json', { ...loaded, responses: [{ ...loaded.responses[0], comment: 42 }] }),
    ),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('bad-trigger.json', { ...loaded, responses: [{ ...loaded.responses[0], triggerEventId: 9 }] }),
    ),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('blank-title.json', { ...loaded, surveys: [{ ...loaded.surveys[0], title: '  ' }] }),
    ),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('bad-status.json', { ...loaded, surveys: [{ ...loaded.surveys[0], status: 'paused' }] }),
    ),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => loadFeedbackFormsTwinFixture(
      write('bad-topic.json', { ...loaded, surveys: [{ ...loaded.surveys[0], triggerTopic: 'unknown.event' }] }),
    ),
    hasCode('BAD_INPUT'),
  );
  const minimal = loadFeedbackFormsTwinFixture(write('min.json', {
    ...loaded,
    responses: [{
      id: 'r-min',
      surveyId: 'survey-post-booking',
      respondentRef: 'contact-syn-min',
      npsRating: 8,
      createdAt: '2026-12-10T10:00:00Z',
    }],
  }));
  assert.equal(minimal.responses[0]?.comment, '');
  assert.equal(minimal.responses[0]?.triggerEventId, null);
});

test('NPS classification and exact integer summary math cover all buckets and boundaries', () => {
  assert.equal(classifyNpsRating(0), 'detractor');
  assert.equal(classifyNpsRating(6), 'detractor');
  assert.equal(classifyNpsRating(7), 'passive');
  assert.equal(classifyNpsRating(8), 'passive');
  assert.equal(classifyNpsRating(9), 'promoter');
  assert.equal(classifyNpsRating(10), 'promoter');

  for (const bad of [-1, 11, 7.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => classifyNpsRating(bad), hasCode('BAD_INPUT'));
  }

  assert.deepEqual(summarizeNps('empty', []), {
    surveyId: 'empty',
    total: 0,
    promoters: 0,
    passives: 0,
    detractors: 0,
    promoterPct: 0,
    passivePct: 0,
    detractorPct: 0,
    npsScore: 0,
  });

  assert.deepEqual(summarizeNps('s-mix', [makeResp(10, '1'), makeResp(7, '2'), makeResp(4, '3')]), {
    surveyId: 's-mix',
    total: 3,
    promoters: 1,
    passives: 1,
    detractors: 1,
    promoterPct: 33,
    passivePct: 33,
    detractorPct: 33,
    npsScore: 0,
  });

  assert.deepEqual(summarizeNps('s-pos', [makeResp(9, '1'), makeResp(10, '2'), makeResp(9, '3'), makeResp(6, '4')]), {
    surveyId: 's-pos',
    total: 4,
    promoters: 3,
    passives: 0,
    detractors: 1,
    promoterPct: 75,
    passivePct: 0,
    detractorPct: 25,
    npsScore: 50,
  });

  assert.deepEqual(summarizeNps('s-neg', [makeResp(0, '1'), makeResp(6, '2')]), {
    surveyId: 's-neg',
    total: 2,
    promoters: 0,
    passives: 0,
    detractors: 2,
    promoterPct: 0,
    passivePct: 0,
    detractorPct: 100,
    npsScore: -100,
  });

  assert.deepEqual(summarizeNps('s-trunc', [makeResp(9, '1'), makeResp(10, '2'), makeResp(8, '3')]), {
    surveyId: 's-trunc',
    total: 3,
    promoters: 2,
    passives: 1,
    detractors: 0,
    promoterPct: 66,
    passivePct: 33,
    detractorPct: 0,
    npsScore: 66,
  });
});

test('twin mode: RBAC denials, survey CRUD, idempotency replay/conflict, and outbox emission', async () => {
  const events: FeedbackOutboxEvent[] = [];
  const twin = createFeedbackFormsAdapter({
    mode: 'twin',
    now: () => '2026-12-10T15:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  await assert.rejects(() => twin.listSurveys(NONE), hasCode('DENIED'));
  await assert.rejects(() => twin.getSurvey(NONE, 'survey-post-booking'), hasCode('DENIED'));
  await assert.rejects(() => twin.listResponses(NONE, 'survey-post-booking'), hasCode('DENIED'));
  await assert.rejects(() => twin.computeNpsSummary(NONE, 'survey-post-booking'), hasCode('DENIED'));
  await assert.rejects(
    () => twin.createSurvey(READER, { title: 'T', prompt: 'P', triggerTopic: 'commerce.order.paid' }, 'fb-k1'),
    hasCode('DENIED'),
  );
  await assert.rejects(
    () => twin.submitResponse(READER, { surveyId: 'survey-post-booking', respondentRef: 'c-1', npsRating: 9 }, 'fb-k2'),
    hasCode('DENIED'),
  );
  await assert.rejects(
    () => twin.ingestTriggerEvent(READER, { topic: 'booking.appointment.booked', eventId: 'ev-1', recipientRef: 'c-1' }),
    hasCode('DENIED'),
  );

  const surveys = await twin.listSurveys(READER);
  assert.equal(surveys.length, 2);
  const bookingSurvey = await twin.getSurvey(READER, 'survey-post-booking');
  assert.equal(bookingSurvey.triggerTopic, 'booking.appointment.booked');
  await assert.rejects(() => twin.getSurvey(READER, 'missing'), hasCode('NOT_FOUND'));
  await assert.rejects(() => twin.listResponses(READER, 'missing'), hasCode('NOT_FOUND'));
  await assert.rejects(() => twin.computeNpsSummary(READER, 'missing'), hasCode('NOT_FOUND'));

  const initialSummary = await twin.computeNpsSummary(READER, 'survey-post-booking');
  assert.deepEqual(initialSummary, {
    surveyId: 'survey-post-booking',
    total: 2,
    promoters: 1,
    passives: 1,
    detractors: 0,
    promoterPct: 50,
    passivePct: 50,
    detractorPct: 0,
    npsScore: 50,
  });

  await assert.rejects(
    () => twin.createSurvey(WRITER, { title: 'Draft', prompt: 'P', triggerTopic: 'commerce.order.paid' }, '  '),
    hasCode('BAD_INPUT', /idempotencyKey/),
  );
  await assert.rejects(
    () => twin.createSurvey(WRITER, { title: ' ', prompt: 'P', triggerTopic: 'commerce.order.paid' }, 'fb-nt'),
    hasCode('BAD_INPUT', /title/),
  );
  await assert.rejects(
    () => twin.createSurvey(WRITER, { title: 'Draft', prompt: ' ', triggerTopic: 'commerce.order.paid' }, 'fb-np'),
    hasCode('BAD_INPUT', /prompt/),
  );
  await assert.rejects(
    () => twin.createSurvey(WRITER, { title: 'Draft', prompt: 'P', triggerTopic: 'commerce.order.paid' }, 'k'.repeat(81)),
    hasCode('BAD_INPUT'),
  );
  const key80 = 'k'.repeat(80);
  const created = await twin.createSurvey(
    WRITER,
    { title: 'Draft Survey', prompt: 'How was it?', triggerTopic: 'commerce.order.paid', status: 'draft' },
    key80,
  );
  const replayedSurvey = await twin.createSurvey(
    WRITER,
    { title: 'Draft Survey', prompt: 'How was it?', triggerTopic: 'commerce.order.paid', status: 'draft' },
    key80,
  );
  assert.deepEqual(created, {
    id: 'survey-3',
    title: 'Draft Survey',
    status: 'draft',
    triggerTopic: 'commerce.order.paid',
    prompt: 'How was it?',
    createdAt: '2026-12-10T15:00:00Z',
  });
  assert.equal(replayedSurvey.id, created.id);
  await assert.rejects(
    () => twin.createSurvey(
      WRITER,
      { title: 'Other Title', prompt: 'How was it?', triggerTopic: 'commerce.order.paid', status: 'draft' },
      key80,
    ),
    hasCode('IDEMPOTENCY_CONFLICT', /survey/),
  );

  const closedSurvey = await twin.createSurvey(
    WRITER,
    { title: 'Closed Survey', prompt: 'Done?', triggerTopic: 'booking.appointment.booked', status: 'completed' },
    'fb-closed',
  );
  assert.equal(closedSurvey.status, 'completed');

  const r1 = await twin.submitResponse(
    WRITER,
    {
      surveyId: 'survey-post-order',
      respondentRef: 'contact-syn-10',
      npsRating: 9,
      comment: 'Quick delivery',
      triggerEventId: 'evt-order-99',
    },
    'fb-r1',
  );
  const r1Replay = await twin.submitResponse(
    WRITER,
    {
      surveyId: 'survey-post-order',
      respondentRef: 'contact-syn-10',
      npsRating: 9,
      comment: 'Quick delivery',
      triggerEventId: 'evt-order-99',
    },
    'fb-r1',
  );
  assert.equal(r1.id, 'resp-4');
  assert.equal(r1.createdAt, '2026-12-10T15:00:00Z');
  assert.equal(r1Replay.id, r1.id);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'forms.response.submitted',
    idempotencyKey: 'fb-r1',
    payload: {
      responseId: 'resp-4',
      surveyId: 'survey-post-order',
      npsRating: 9,
      bucket: 'promoter',
      respondentRef: 'contact-syn-10',
      triggerEventId: 'evt-order-99',
    },
  });
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: ' ', respondentRef: 'c-1', npsRating: 8 }, 'fb-ns'),
    hasCode('BAD_INPUT', /surveyId/),
  );
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: 'survey-post-order', respondentRef: ' ', npsRating: 8 }, 'fb-nr'),
    hasCode('BAD_INPUT', /respondentRef/),
  );
  await assert.rejects(
    () => twin.submitResponse(
      WRITER,
      { surveyId: 'survey-post-order', respondentRef: 'contact-syn-10', npsRating: 2, comment: 'Quick delivery' },
      'fb-r1',
    ),
    hasCode('IDEMPOTENCY_CONFLICT', /response/),
  );
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: 'missing', respondentRef: 'c-1', npsRating: 8 }, 'fb-miss'),
    hasCode('NOT_FOUND'),
  );
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: created.id, respondentRef: 'c-1', npsRating: 8 }, 'fb-draft'),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: closedSurvey.id, respondentRef: 'c-1', npsRating: 8 }, 'fb-comp'),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: 'survey-post-order', respondentRef: 'c-1', npsRating: 11 }, 'fb-hi'),
    hasCode('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.submitResponse(WRITER, { surveyId: 'survey-post-order', respondentRef: 'c-1', npsRating: -1 }, 'fb-lo'),
    hasCode('BAD_INPUT'),
  );

  const orderResponses = await twin.listResponses(READER, 'survey-post-order');
  assert.deepEqual(orderResponses.map((r) => r.id), ['resp-syn-103', 'resp-4']);
  const orderSummary = await twin.computeNpsSummary(READER, 'survey-post-order');
  assert.equal(orderSummary.npsScore, 0);

  const rMinimal = await twin.submitResponse(
    WRITER,
    { surveyId: 'survey-post-order', respondentRef: 'contact-syn-11', npsRating: 8 },
    'fb-rmin',
  );
  assert.equal(rMinimal.comment, '');
  assert.equal(rMinimal.triggerEventId, null);
});

test('twin mode: consumes booking.appointment.booked and commerce.order.paid deterministically', async () => {
  const twin = createFeedbackFormsTwin({ now: () => '2026-12-10T16:00:00Z' });
  const inv1 = await twin.ingestTriggerEvent(WRITER, {
    topic: 'booking.appointment.booked',
    eventId: 'bk-10',
    recipientRef: 'contact-syn-20',
  });
  const inv1Dup = await twin.ingestTriggerEvent(WRITER, {
    topic: 'booking.appointment.booked',
    eventId: 'bk-10',
    recipientRef: 'contact-syn-20',
  });
  assert.deepEqual(inv1, {
    id: 'invite-bk-10',
    surveyId: 'survey-post-booking',
    triggerTopic: 'booking.appointment.booked',
    triggerEventId: 'bk-10',
    recipientRef: 'contact-syn-20',
    queuedAt: '2026-12-10T16:00:00Z',
  });
  assert.deepEqual(inv1Dup, inv1);
  await assert.rejects(
    () => twin.ingestTriggerEvent(WRITER, {
      topic: 'booking.appointment.booked',
      eventId: ' ',
      recipientRef: 'contact-syn-20',
    }),
    hasCode('BAD_INPUT', /eventId/),
  );
  await assert.rejects(
    () => twin.ingestTriggerEvent(WRITER, {
      topic: 'booking.appointment.booked',
      eventId: 'bk-10',
      recipientRef: ' ',
    }),
    hasCode('BAD_INPUT', /recipientRef/),
  );
  await assert.rejects(
    () => twin.ingestTriggerEvent(WRITER, {
      topic: 'booking.appointment.booked',
      eventId: 'bk-10',
      recipientRef: 'contact-syn-other',
    }),
    hasCode('IDEMPOTENCY_CONFLICT', /trigger/),
  );

  const inv2 = await twin.ingestTriggerEvent(WRITER, {
    topic: 'commerce.order.paid',
    eventId: 'ord-22',
    recipientRef: 'contact-syn-21',
  });
  assert.equal(inv2.surveyId, 'survey-post-order');
  assert.equal(inv2.id, 'invite-ord-22');

  const emptyTwin = createFeedbackFormsTwin({
    fixture: { ...DEFAULT_FEEDBACK_FIXTURE, surveys: [] },
  });
  await assert.rejects(
    () => emptyTwin.ingestTriggerEvent(WRITER, {
      topic: 'commerce.order.paid',
      eventId: 'ord-none',
      recipientRef: 'contact-syn-22',
    }),
    hasCode('NOT_FOUND'),
  );

  const draftOnlyTwin = createFeedbackFormsTwin({
    fixture: {
      ...DEFAULT_FEEDBACK_FIXTURE,
      surveys: [{
        id: 'survey-draft',
        title: 'Draft',
        status: 'draft',
        triggerTopic: 'booking.appointment.booked',
        prompt: 'P',
        createdAt: '2026-12-10T09:00:00Z',
      }],
    },
  });
  await assert.rejects(
    () => draftOnlyTwin.ingestTriggerEvent(WRITER, {
      topic: 'booking.appointment.booked',
      eventId: 'bk-draft',
      recipientRef: 'contact-syn-23',
    }),
    hasCode('NOT_FOUND'),
  );
});

test('live mode: enforces HTTPS-only (except loopback), required base URL, and token env var', (t) => {
  const envKey = 'FB_TEST_TOKEN_VAR';
  const prev = process.env[envKey];
  t.after(() => {
    if (prev === undefined) delete process.env[envKey];
    else process.env[envKey] = prev;
  });

  assert.throws(() => createFeedbackFormsAdapter({ mode: 'live' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), hasCode('MISCONFIGURED'));
  assert.throws(
    () => createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'http://forms.example.com' }),
    hasCode('MISCONFIGURED'),
  );
  assert.throws(
    () => createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'ftp://forms.example.com' }),
    hasCode('MISCONFIGURED'),
  );

  delete process.env[envKey];
  assert.throws(
    () => createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'https://forms.example.com', apiTokenEnv: envKey }),
    hasCode('MISCONFIGURED'),
  );
  process.env[envKey] = '';
  assert.throws(
    () => createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'https://forms.example.com', apiTokenEnv: envKey }),
    hasCode('MISCONFIGURED'),
  );

  process.env[envKey] = 'test-token-1';
  assert.ok(createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:3000', apiTokenEnv: envKey }));
  assert.ok(createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'http://localhost:3000', apiTokenEnv: envKey }));
  assert.ok(createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'http://[::1]:3000', apiTokenEnv: envKey }));
  assert.ok(createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'https://forms.example.com///' }));
});

test('live mode: Formbricks wire calls, redirect manual, headers, idempotency, outbox, and body cancel on errors', async (t) => {
  const envKey = 'FB_WIRE_TEST_TOKEN';
  const prev = process.env[envKey];
  process.env[envKey] = 'test-token-1';
  t.after(() => {
    if (prev === undefined) delete process.env[envKey];
    else process.env[envKey] = prev;
  });

  const survey: Survey = {
    id: 'srv-1',
    title: 'Post Booking',
    status: 'inProgress',
    triggerTopic: 'booking.appointment.booked',
    prompt: 'Recommend us?',
    createdAt: '2026-12-10T09:00:00Z',
  };
  const draftSurvey: Survey = { ...survey, id: 'srv-draft', status: 'draft' };
  const liveResp: SurveyResponse = {
    id: 'rsp-1',
    surveyId: 'srv-1',
    respondentRef: 'contact-syn-50',
    npsRating: 10,
    comment: 'Great',
    triggerEventId: 'evt-50',
    createdAt: '2026-12-10T10:00:00Z',
  };

  interface CallRecord {
    readonly url: string;
    readonly method: string;
    readonly redirect: string | undefined;
    readonly contentType: string | null;
    readonly apiKey: string | null;
    readonly idempKey: string | null;
    readonly hasSignal: boolean;
    readonly body: string | null;
  }
  const calls: CallRecord[] = [];
  let override: (() => Response | Promise<Response>) | null = null;
  let cancelledCount = 0;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      redirect: init?.redirect,
      contentType: hdrs.get('content-type'),
      apiKey: hdrs.get('x-api-key'),
      idempKey: hdrs.get('idempotency-key'),
      hasSignal: init?.signal !== undefined,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    if (override !== null) return override();
    if (url.endsWith('/api/v1/management/surveys') && (init?.method ?? 'GET') === 'GET') {
      return jsonResponse({ data: [survey] });
    }
    if (url.endsWith('/api/v1/management/surveys/srv-1')) return jsonResponse({ data: survey });
    if (url.endsWith('/api/v1/management/surveys/srv-draft')) return jsonResponse({ data: draftSurvey });
    if (url.endsWith('/api/v1/management/surveys') && init?.method === 'POST') return jsonResponse(survey, 201);
    if (url.endsWith('/api/v1/management/responses') && init?.method === 'POST') return jsonResponse({ data: liveResp }, 201);
    if (url.endsWith('/api/v1/management/responses?surveyId=srv-1')) {
      return jsonResponse({ data: [liveResp, { ...liveResp, id: 'rsp-2', npsRating: 5 }] });
    }
    return jsonResponse({}, 404);
  });

  const events: FeedbackOutboxEvent[] = [];
  const live = createFeedbackFormsAdapter({
    mode: 'live',
    liveBaseUrl: 'https://forms.example.com/',
    apiTokenEnv: envKey,
    timeoutMs: 1_500,
    now: () => '2026-12-10T17:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  const surveys = await live.listSurveys(READER);
  assert.equal(surveys[0]?.id, 'srv-1');
  assert.equal(calls[0]?.url, 'https://forms.example.com/api/v1/management/surveys');
  assert.equal(calls[0]?.redirect, 'manual');
  assert.equal(calls[0]?.apiKey, 'test-token-1');
  assert.equal(calls[0]?.hasSignal, true);

  assert.equal((await live.getSurvey(READER, 'srv-1')).id, 'srv-1');

  const c1 = await live.createSurvey(
    WRITER,
    { title: 'Post Booking', prompt: 'Recommend us?', triggerTopic: 'booking.appointment.booked' },
    'fb-live-s1',
  );
  const c2 = await live.createSurvey(
    WRITER,
    { title: 'Post Booking', prompt: 'Recommend us?', triggerTopic: 'booking.appointment.booked' },
    'fb-live-s1',
  );
  assert.equal(c1.id, 'srv-1');
  assert.equal(c2.id, c1.id);
  const postSurveyCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/surveys'));
  assert.equal(postSurveyCalls.length, 1);
  assert.equal(postSurveyCalls[0]?.idempKey, 'fb-live-s1');
  assert.deepEqual(JSON.parse(postSurveyCalls[0]?.body ?? '{}'), {
    title: 'Post Booking',
    prompt: 'Recommend us?',
    triggerTopic: 'booking.appointment.booked',
    status: 'inProgress',
  });
  await assert.rejects(
    () => live.createSurvey(WRITER, { title: ' ', prompt: 'P', triggerTopic: 'commerce.order.paid' }, 'fb-lt'),
    hasCode('BAD_INPUT', /title/),
  );
  await assert.rejects(
    () => live.createSurvey(WRITER, { title: 'T', prompt: ' ', triggerTopic: 'commerce.order.paid' }, 'fb-lp'),
    hasCode('BAD_INPUT', /prompt/),
  );
  await assert.rejects(
    () => live.createSurvey(
      WRITER,
      { title: 'Changed', prompt: 'Recommend us?', triggerTopic: 'booking.appointment.booked' },
      'fb-live-s1',
    ),
    hasCode('IDEMPOTENCY_CONFLICT', /survey/),
  );

  const sub1 = await live.submitResponse(
    WRITER,
    {
      surveyId: 'srv-1',
      respondentRef: 'contact-syn-50',
      npsRating: 10,
      comment: 'Great',
      triggerEventId: 'evt-50',
    },
    'fb-live-r1',
  );
  const sub2 = await live.submitResponse(
    WRITER,
    {
      surveyId: 'srv-1',
      respondentRef: 'contact-syn-50',
      npsRating: 10,
      comment: 'Great',
      triggerEventId: 'evt-50',
    },
    'fb-live-r1',
  );
  assert.equal(sub1.id, 'rsp-1');
  assert.equal(sub2.id, sub1.id);
  const postRespCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/responses'));
  assert.equal(postRespCalls.length, 1);
  assert.equal(postRespCalls[0]?.idempKey, 'fb-live-r1');
  assert.deepEqual(JSON.parse(postRespCalls[0]?.body ?? '{}'), {
    surveyId: 'srv-1',
    respondentRef: 'contact-syn-50',
    npsRating: 10,
    comment: 'Great',
    triggerEventId: 'evt-50',
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.payload['bucket'], 'promoter');
  await assert.rejects(
    () => live.submitResponse(WRITER, { surveyId: ' ', respondentRef: 'c-1', npsRating: 9 }, 'fb-lns'),
    hasCode('BAD_INPUT', /surveyId/),
  );
  await assert.rejects(
    () => live.submitResponse(WRITER, { surveyId: 'srv-1', respondentRef: ' ', npsRating: 9 }, 'fb-lnr'),
    hasCode('BAD_INPUT', /respondentRef/),
  );
  await assert.rejects(
    () => live.submitResponse(
      WRITER,
      { surveyId: 'srv-1', respondentRef: 'contact-syn-50', npsRating: 3, comment: 'Great' },
      'fb-live-r1',
    ),
    hasCode('IDEMPOTENCY_CONFLICT', /response/),
  );
  await assert.rejects(
    () => live.submitResponse(WRITER, { surveyId: 'srv-draft', respondentRef: 'c-1', npsRating: 9 }, 'fb-live-dr'),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => live.submitResponse(WRITER, { surveyId: 'srv-1', respondentRef: 'c-1', npsRating: 12 }, 'fb-live-bad'),
    hasCode('BAD_INPUT'),
  );

  const listR = await live.listResponses(READER, 'srv-1');
  assert.equal(listR.length, 2);
  const sum = await live.computeNpsSummary(READER, 'srv-1');
  assert.equal(sum.npsScore, 0);

  const inv = await live.ingestTriggerEvent(WRITER, {
    topic: 'booking.appointment.booked',
    eventId: 'ev-live-1',
    recipientRef: 'contact-syn-50',
  });
  assert.equal(inv.surveyId, 'srv-1');
  assert.equal(inv.queuedAt, '2026-12-10T17:00:00Z');
  for (const call of calls) {
    assert.equal(call.redirect, 'manual');
    assert.equal(call.hasSignal, true);
    assert.equal(call.contentType, 'application/json');
    assert.equal(call.apiKey, 'test-token-1');
  }

  await assert.rejects(() => live.listSurveys(NONE), hasCode('DENIED'));
  await assert.rejects(() => live.getSurvey(NONE, 'srv-1'), hasCode('DENIED'));
  await assert.rejects(() => live.listResponses(NONE, 'srv-1'), hasCode('DENIED'));
  await assert.rejects(() => live.computeNpsSummary(NONE, 'srv-1'), hasCode('DENIED'));
  await assert.rejects(
    () => live.createSurvey(READER, { title: 'T', prompt: 'P', triggerTopic: 'commerce.order.paid' }, 'fb-d'),
    hasCode('DENIED'),
  );
  await assert.rejects(
    () => live.submitResponse(READER, { surveyId: 'srv-1', respondentRef: 'c', npsRating: 8 }, 'fb-d2'),
    hasCode('DENIED'),
  );
  await assert.rejects(
    () => live.ingestTriggerEvent(READER, { topic: 'commerce.order.paid', eventId: 'e', recipientRef: 'r' }),
    hasCode('DENIED'),
  );

  const statusCases: readonly (readonly [number, string])[] = [
    [302, 'UPSTREAM'],
    [401, 'DENIED'],
    [403, 'DENIED'],
    [404, 'NOT_FOUND'],
    [409, 'IDEMPOTENCY_CONFLICT'],
    [422, 'BAD_INPUT'],
    [500, 'UPSTREAM'],
    [503, 'UPSTREAM'],
  ];
  for (const [status, expectedCode] of statusCases) {
    override = () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('err'));
        },
        cancel() {
          cancelledCount += 1;
        },
      });
      return new Response(stream, { status });
    };
    await assert.rejects(() => live.listSurveys(READER), hasCode(expectedCode, /failed listing surveys/));
  }
  assert.equal(cancelledCount, statusCases.length);
  override = () => jsonResponse({}, 404);
  await assert.rejects(() => live.getSurvey(READER, 's-miss'), hasCode('NOT_FOUND', /failed fetching survey "s-miss"/));
  await assert.rejects(
    () => live.listResponses(READER, 's-miss'),
    hasCode('NOT_FOUND', /failed listing responses for "s-miss"/),
  );
  await assert.rejects(
    () => live.createSurvey(WRITER, { title: 'F', prompt: 'P', triggerTopic: 'commerce.order.paid' }, 'fb-fail-s'),
    hasCode('NOT_FOUND', /failed creating survey/),
  );
  let reqNum = 0;
  override = () => {
    reqNum += 1;
    return reqNum === 1 ? jsonResponse({ data: survey }) : jsonResponse({}, 500);
  };
  await assert.rejects(
    () => live.submitResponse(WRITER, { surveyId: 'srv-1', respondentRef: 'c-1', npsRating: 9 }, 'fb-fail-r'),
    hasCode('UPSTREAM', /failed submitting response/),
  );

  override = () => jsonResponse({ data: { notAnArray: true } });
  await assert.rejects(() => live.listSurveys(READER), hasCode('UPSTREAM'));
  await assert.rejects(() => live.listResponses(READER, 'srv-1'), hasCode('UPSTREAM'));

  override = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
  await assert.rejects(() => live.getSurvey(READER, 'srv-1'), (err: unknown) => {
    return err instanceof DOMException && err.name === 'TimeoutError';
  });

  const noToken = createFeedbackFormsAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:4100' });
  override = () => jsonResponse({ data: [survey] });
  await noToken.listSurveys(READER);
  assert.equal(calls.at(-1)?.apiKey, null);
});
