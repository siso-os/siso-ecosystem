// Unit tests for the booking business block adapter (twin fixture, RBAC, overlap guard, money wire, live fetch).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BookingAdapterError,
  DEFAULT_BOOKING_FIXTURE_PATH,
  createBookingAdapter,
  createBookingTwin,
  loadBookingTwinFixture,
  parseMinorMoney,
  type ActorContext,
  type AdapterMode,
  type Appointment,
  type AppointmentStatus,
  type AvailabilityWindow,
  type BookAppointmentInput,
  type BookingAdapterConfig,
  type BookingCapability,
  type BookingErrorCode,
  type BookingOutboxEvent,
  type BookingOutboxTopic,
  type BookingPort,
  type BookingTwinFixture,
  type CaptureDepositInput,
  type DepositReceipt,
  type DepositStatus,
  type MinorMoney,
  type SetAvailabilityInput,
} from './booking-adapter.ts';

const READER: ActorContext = { seatId: 'seat-read', capabilities: ['bookings.read'] };
const WRITER: ActorContext = { seatId: 'seat-write', capabilities: ['bookings.read', 'bookings.write'] };
const SCHEDULER: ActorContext = { seatId: 'seat-sched', capabilities: ['bookings.read', 'availability.write'] };
const FULL: ActorContext = {
  seatId: 'seat-full',
  capabilities: ['bookings.read', 'bookings.write', 'availability.write'],
};

const hasCode = (expected: BookingErrorCode) => (err: unknown): boolean =>
  err instanceof BookingAdapterError && err.code === expected;

test('twin fixture loads synthetic booking seed with zero PII and validates wire types', () => {
  const fixture: BookingTwinFixture = loadBookingTwinFixture(DEFAULT_BOOKING_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'booking');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.upstream, 'calcom/cal.com');
  assert.equal(fixture.availability.length, 3);
  assert.equal(fixture.appointments.length, 2);
  assert.equal(fixture.appointments[0]?.status satisfies AppointmentStatus | undefined, 'booked');
  assert.equal(fixture.appointments[0]?.depositStatus satisfies DepositStatus | undefined, 'pending');
  assert.equal(fixture.appointments[1]?.status, 'cancelled');

  const directTwin: BookingPort = createBookingTwin();
  assert.ok(directTwin);
});

test('parseMinorMoney enforces strict int-string+iso4217 and rejects floats and numbers', () => {
  const valid: MinorMoney = parseMinorMoney({ amountMinor: '2500', currency: 'USD' });
  assert.deepEqual(valid, { amountMinor: '2500', currency: 'USD' });
  assert.deepEqual(parseMinorMoney({ amountMinor: '0', currency: 'EUR' }), { amountMinor: '0', currency: 'EUR' });

  assert.throws(() => parseMinorMoney({ amountMinor: '0', currency: 'USD' }, { positive: true }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: 2500, currency: 'USD' }), hasCode('BAD_INPUT'));
  const badFloat: unknown = JSON.parse('25.5');
  assert.throws(() => parseMinorMoney({ amountMinor: badFloat, currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '25.50', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '-100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '1e3', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '2500', currency: 'usd' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '2500', currency: 'US' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney('2500 USD'), hasCode('BAD_INPUT'));
});

test('twin mode enforces capability RBAC for every BookingPort method', async () => {
  const cap: BookingCapability = 'bookings.write';
  assert.equal(cap, 'bookings.write');
  const mode: AdapterMode = 'twin';
  const cfg: BookingAdapterConfig = { mode };
  const twin = createBookingAdapter(cfg);
  const noCaps: ActorContext = { seatId: 'seat-none', capabilities: [] };

  await assert.rejects(() => twin.listAvailability(noCaps), hasCode('DENIED'));
  await assert.rejects(() => twin.setAvailability(READER, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-28T09:00:00Z',
    endUtc: '2026-12-28T12:00:00Z',
  }), hasCode('DENIED'));
  await assert.rejects(() => twin.bookAppointment(READER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-03',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    idempotencyKey: 'idem-denied-book-1',
  }), hasCode('DENIED'));
  await assert.rejects(() => twin.cancelAppointment(SCHEDULER, 'apt-101'), hasCode('DENIED'));
  await assert.rejects(() => twin.captureDeposit(SCHEDULER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2500', currency: 'USD' },
    idempotencyKey: 'idem-denied-dep-1',
  }), hasCode('DENIED'));
});

test('twin mode prevents double-booking, allows back-to-back and other resources, and frees cancelled slots', async () => {
  const events: BookingOutboxEvent[] = [];
  const twin = createBookingAdapter({
    mode: 'twin',
    now: () => '2026-12-25T10:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  const avail: readonly AvailabilityWindow[] = await twin.listAvailability(READER, 'resource-room-a');
  assert.equal(avail.length, 2);

  // Overlapping with seed apt-101 (09:00..10:00 on resource-room-a)
  for (const [startUtc, endUtc] of [
    ['2026-12-26T09:00:00Z', '2026-12-26T10:00:00Z'],
    ['2026-12-26T09:30:00Z', '2026-12-26T10:30:00Z'],
    ['2026-12-26T08:30:00Z', '2026-12-26T09:30:00Z'],
    ['2026-12-26T09:15:00Z', '2026-12-26T09:45:00Z'],
  ] as const) {
    await assert.rejects(() => twin.bookAppointment(WRITER, {
      resourceId: 'resource-room-a',
      contactRef: 'contact-synthetic-09',
      startUtc,
      endUtc,
      idempotencyKey: `idem-overlap-${startUtc}`,
    }), hasCode('CONFLICT'));
  }

  // Invalid UTC timestamp / reversed interval / unavailable window
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-09',
    startUtc: '2026-02-30T09:00:00Z',
    endUtc: '2026-02-30T10:00:00Z',
    idempotencyKey: 'idem-bad-date',
  }), hasCode('BAD_INPUT'));
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-09',
    startUtc: '2026-12-26T12:00:00Z',
    endUtc: '2026-12-26T12:00:00Z',
    idempotencyKey: 'idem-zero-len',
  }), hasCode('BAD_INPUT'));
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-09',
    startUtc: '2026-12-27T09:00:00Z',
    endUtc: '2026-12-27T10:00:00Z',
    idempotencyKey: 'idem-inactive-win',
  }), hasCode('CONFLICT'));

  // Back-to-back on same resource succeeds (10:00..11:00 touches 09:00..10:00 without overlapping)
  const bookInput: BookAppointmentInput = {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-03',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    deposit: { amountMinor: '3000', currency: 'USD' },
    idempotencyKey: 'idem-book-103',
  };
  const booked: Appointment = await twin.bookAppointment(WRITER, bookInput);
  assert.equal(booked.status, 'booked');
  assert.equal(booked.depositStatus, 'pending');

  // Same time slot on a different resource succeeds; seed apt-102 (11:00..12:00) is cancelled so re-booking succeeds
  const roomB = await twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-b',
    contactRef: 'contact-synthetic-04',
    startUtc: '2026-12-26T09:00:00Z',
    endUtc: '2026-12-26T10:00:00Z',
    idempotencyKey: 'idem-book-room-b',
  });
  assert.equal(roomB.resourceId, 'resource-room-b');
  const rebookedCancelled = await twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-b',
    contactRef: 'contact-synthetic-05',
    startUtc: '2026-12-26T11:00:00Z',
    endUtc: '2026-12-26T12:00:00Z',
    idempotencyKey: 'idem-rebook-102',
  });
  assert.equal(rebookedCancelled.status, 'booked');

  // Activate a new availability window spanning adjacent segments
  const setInput: SetAvailabilityInput = {
    id: 'avail-room-a-02',
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T12:00:00Z',
    active: true,
  };
  const updated = await twin.setAvailability(FULL, setInput);
  assert.equal(updated.active, true);
  await twin.setAvailability(FULL, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T12:00:00Z',
    endUtc: '2026-12-27T15:00:00Z',
    active: true,
  });
  const acrossAdjacent = await twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-06',
    startUtc: '2026-12-27T11:30:00Z',
    endUtc: '2026-12-27T12:30:00Z',
    idempotencyKey: 'idem-book-adjacent',
  });
  assert.equal(acrossAdjacent.status, 'booked');

  // Cancelling frees the slot for re-booking and emits booking.appointment.cancelled once
  const cancelled = await twin.cancelAppointment(WRITER, booked.id, 'customer requested move');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelledAt, '2026-12-25T10:00:00Z');
  const cancelledAgain = await twin.cancelAppointment(WRITER, booked.id);
  assert.equal(cancelledAgain.status, 'cancelled');
  assert.equal(events.filter((e) => e.topic === 'booking.appointment.cancelled').length, 1);

  const rebooked = await twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-07',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    idempotencyKey: 'idem-book-freed-slot',
  });
  assert.equal(rebooked.status, 'booked');
  assert.notEqual(rebooked.id, booked.id);

  await assert.rejects(() => twin.cancelAppointment(WRITER, 'apt-missing'), hasCode('NOT_FOUND'));
});

test('twin mode deduplicates idempotency keys, rejects mismatches, and posts integer-minor deposits', async () => {
  const events: BookingOutboxEvent[] = [];
  const twin = createBookingAdapter({
    mode: 'twin',
    now: () => '2026-12-25T11:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  // Booking idempotency replay returns same record with zero extra outbox events
  const input: BookAppointmentInput = {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-10',
    startUtc: '2026-12-26T13:00:00Z',
    endUtc: '2026-12-26T14:00:00Z',
    deposit: { amountMinor: '4000', currency: 'USD' },
    idempotencyKey: 'idem-book-dup-1',
  };
  const b1 = await twin.bookAppointment(WRITER, input);
  const b2 = await twin.bookAppointment(WRITER, input);
  assert.equal(b1.id, b2.id);
  assert.equal(events.filter((e) => e.topic === 'booking.appointment.booked').length, 1);

  await assert.rejects(() => twin.bookAppointment(WRITER, {
    ...input,
    contactRef: 'contact-synthetic-other',
  }), hasCode('IDEMPOTENCY_CONFLICT'));

  // Deposit rejections: float/number, wrong currency, wrong amount, cancelled appointment
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '25.00', currency: 'USD' },
    idempotencyKey: 'idem-dep-float',
  }), hasCode('BAD_INPUT'));
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2500', currency: 'EUR' },
    idempotencyKey: 'idem-dep-cur',
  }), hasCode('BAD_INPUT'));
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2000', currency: 'USD' },
    idempotencyKey: 'idem-dep-amt',
  }), hasCode('BAD_INPUT'));
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-102',
    amount: { amountMinor: '5000', currency: 'EUR' },
    idempotencyKey: 'idem-dep-cancelled',
  }), hasCode('CONFLICT'));
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-missing',
    amount: { amountMinor: '2500', currency: 'USD' },
    idempotencyKey: 'idem-dep-missing',
  }), hasCode('NOT_FOUND'));

  // Valid capture + idempotency replay + conflict checks
  const depInput: CaptureDepositInput = {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2500', currency: 'USD' },
    idempotencyKey: 'idem-dep-101',
  };
  const d1: DepositReceipt = await twin.captureDeposit(WRITER, depInput);
  const d2: DepositReceipt = await twin.captureDeposit(WRITER, depInput);
  assert.equal(d1.id, d2.id);
  assert.equal(d1.wire, 'int-string+iso4217');
  assert.equal(d1.ledgerSync, 'post-journal');
  assert.equal(d1.amountMinor, '2500');
  assert.equal(d1.currency, 'USD');

  const paymentEvents = events.filter((e) => e.topic === 'booking.payment.captured');
  assert.equal(paymentEvents.length, 1);
  assert.equal(paymentEvents[0]?.payload['ledgerSync'], 'post-journal');
  assert.equal(paymentEvents[0]?.payload['wire'], 'int-string+iso4217');
  assert.equal(paymentEvents[0]?.payload['amountMinor'], '2500');

  await assert.rejects(() => twin.captureDeposit(WRITER, {
    ...depInput,
    amount: { amountMinor: '2600', currency: 'USD' },
  }), hasCode('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2500', currency: 'USD' },
    idempotencyKey: 'idem-dep-101-second',
  }), hasCode('CONFLICT'));

  const seenTopics = new Set<BookingOutboxTopic>(events.map((e) => e.topic));
  assert.ok(seenTopics.has('booking.appointment.booked'));
  assert.ok(seenTopics.has('booking.payment.captured'));
});

test('live mode validates config, speaks Cal.com-shaped HTTP via mocked fetch, and handles errors/timeouts', async (t) => {
  assert.throws(() => createBookingAdapter({ mode: 'live' }), hasCode('MISCONFIGURED'));
  assert.throws(
    () => createBookingAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:1', requestTimeoutMs: 0 }),
    hasCode('MISCONFIGURED'),
  );

  const calls: Array<{ readonly url: string; readonly method: string; readonly auth: string | null; readonly key: string | null }> = [];
  const events: BookingOutboxEvent[] = [];
  process.env['BOOKING_TEST_API_TOKEN'] = 'synthetic-cal-token';
  t.after(() => {
    delete process.env['BOOKING_TEST_API_TOKEN'];
  });

  const liveApt: Appointment = {
    id: 'apt-live-1',
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    status: 'booked',
    deposit: { amountMinor: '1500', currency: 'GBP' },
    depositStatus: 'pending',
    idempotencyKey: 'idem-live-book-1',
    createdAt: '2026-12-25T12:00:00Z',
    cancelledAt: null,
  };
  const liveReceipt: DepositReceipt = {
    id: 'dep-live-1',
    appointmentId: 'apt-live-1',
    amountMinor: '1500',
    currency: 'GBP',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    idempotencyKey: 'idem-live-dep-1',
    capturedAt: '2026-12-25T12:05:00Z',
  };

  let mode: 'ok' | 'conflict' | 'auth' | 'not-found' | 'bad' | 'upstream' | 'timeout' = 'ok';
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const reqHeaders = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: reqHeaders.get('authorization'),
      key: reqHeaders.get('idempotency-key'),
    });
    assert.ok(init?.signal !== undefined && init.signal !== null, 'every live fetch must include AbortSignal');

    if (mode === 'timeout') {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    if (mode === 'conflict') {
      return new Response(JSON.stringify({ error: 'slot already booked' }), { status: 409 });
    }
    if (mode === 'auth') return new Response(JSON.stringify({ error: 'bad token' }), { status: 401 });
    if (mode === 'not-found') return new Response(JSON.stringify({ error: 'missing' }), { status: 404 });
    if (mode === 'bad') return new Response(JSON.stringify({ error: 'invalid payload' }), { status: 422 });
    if (mode === 'upstream') return new Response(JSON.stringify({ error: 'cal error' }), { status: 502 });

    if (url.includes('/v2/availability') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({
        availability: [{
          id: 'avail-live-1',
          resourceId: 'resource-room-a',
          startUtc: '2026-12-26T08:00:00Z',
          endUtc: '2026-12-26T18:00:00Z',
          active: true,
        }],
      }), { status: 200 });
    }
    if (url.endsWith('/v2/availability') && init?.method === 'POST') {
      return new Response(JSON.stringify({
        id: 'avail-live-2',
        resourceId: 'resource-room-a',
        startUtc: '2026-12-27T08:00:00Z',
        endUtc: '2026-12-27T18:00:00Z',
        active: true,
      }), { status: 200 });
    }
    if (url.endsWith('/v2/bookings') && init?.method === 'POST') {
      return new Response(JSON.stringify(liveApt), { status: 201 });
    }
    if (url.endsWith('/cancel')) {
      return new Response(JSON.stringify({ ...liveApt, status: 'cancelled', cancelledAt: '2026-12-25T12:10:00Z' }), {
        status: 200,
      });
    }
    if (url.endsWith('/deposit')) {
      return new Response(JSON.stringify(liveReceipt), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 404 });
  });

  const live = createBookingAdapter({
    mode: 'live',
    liveBaseUrl: 'https://cal.example.test/',
    apiTokenEnv: 'BOOKING_TEST_API_TOKEN',
    requestTimeoutMs: 250,
    onOutboxEvent: (ev) => events.push(ev),
  });

  const avail = await live.listAvailability(READER, 'resource-room-a');
  assert.equal(avail[0]?.id, 'avail-live-1');
  const setRes = await live.setAvailability(SCHEDULER, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T18:00:00Z',
  });
  assert.equal(setRes.id, 'avail-live-2');

  const booked = await live.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    deposit: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-book-1',
  });
  assert.equal(booked.id, 'apt-live-1');

  const dep = await live.captureDeposit(WRITER, {
    appointmentId: 'apt-live-1',
    amount: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-dep-1',
  });
  assert.equal(dep.ledgerSync, 'post-journal');

  const cancelled = await live.cancelAppointment(WRITER, 'apt-live-1', 'rescheduled');
  assert.equal(cancelled.status, 'cancelled');

  assert.equal(events.length, 3);
  assert.ok(calls.every((c) => c.auth === 'Bearer synthetic-cal-token'));
  assert.equal(calls[2]?.key, 'idem-live-book-1');
  assert.equal(calls[3]?.key, 'idem-live-dep-1');

  // Guard rejects invalid inputs before touching network
  const countBefore = calls.length;
  await assert.rejects(() => live.captureDeposit(WRITER, {
    appointmentId: 'apt-live-1',
    amount: { amountMinor: '15.00', currency: 'GBP' },
    idempotencyKey: 'idem-live-float',
  }), hasCode('BAD_INPUT'));
  assert.equal(calls.length, countBefore);

  mode = 'conflict';
  await assert.rejects(() => live.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    idempotencyKey: 'idem-live-conflict',
  }), hasCode('CONFLICT'));
  mode = 'auth';
  await assert.rejects(() => live.listAvailability(READER), hasCode('DENIED'));
  mode = 'not-found';
  await assert.rejects(() => live.cancelAppointment(WRITER, 'apt-missing'), hasCode('NOT_FOUND'));
  mode = 'bad';
  await assert.rejects(() => live.listAvailability(READER), hasCode('BAD_INPUT'));
  mode = 'upstream';
  await assert.rejects(() => live.listAvailability(READER), hasCode('UPSTREAM'));
  mode = 'timeout';
  await assert.rejects(() => live.listAvailability(READER), (e: unknown) => e instanceof Error && e.name === 'TimeoutError');
});
