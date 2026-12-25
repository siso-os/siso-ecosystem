// Unit tests for the booking business block adapter (twin fixture, RBAC, overlap guard, money wire, live fetch).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as storeIndex from './index.ts';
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
  err instanceof BookingAdapterError && err.name === 'BookingAdapterError' && err.code === expected;

const hasErr = (expected: BookingErrorCode, snippet: string) => (err: unknown): boolean =>
  err instanceof BookingAdapterError
  && err.name === 'BookingAdapterError'
  && err.code === expected
  && err.message.includes(snippet);

const SEED_APT_101 = {
  resourceId: 'resource-room-a',
  contactRef: 'contact-synthetic-01',
  startUtc: '2026-12-26T09:00:00Z',
  endUtc: '2026-12-26T10:00:00Z',
  deposit: { amountMinor: '2500', currency: 'USD' },
  idempotencyKey: 'seed-apt-101',
} as const;

test('store barrel re-exports booking adapter surface', () => {
  assert.equal(storeIndex.BookingAdapterError, BookingAdapterError);
  assert.equal(storeIndex.DEFAULT_BOOKING_FIXTURE_PATH, DEFAULT_BOOKING_FIXTURE_PATH);
  assert.equal(storeIndex.createBookingAdapter, createBookingAdapter);
  assert.equal(storeIndex.createBookingTwin, createBookingTwin);
  assert.equal(storeIndex.loadBookingTwinFixture, loadBookingTwinFixture);
  assert.equal(storeIndex.parseMinorMoney, parseMinorMoney);
});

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
  assert.equal(fixture.appointments[0]?.idempotencyKey, 'seed-apt-101');
  assert.equal(fixture.appointments[0]?.cancelledAt, null);
  assert.equal(fixture.appointments[1]?.status, 'cancelled');
  assert.equal(fixture.appointments[1]?.cancelledAt, '2026-12-21T09:30:00Z');

  const directTwin: BookingPort = createBookingTwin();
  assert.ok(directTwin);
});

test('loadBookingTwinFixture validates schema, syntheticOnly, arrays, and nested record fields', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'booking-fixture-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const writeFixture = (name: string, data: unknown): string => {
    const filePath = join(dir, name);
    writeFileSync(filePath, JSON.stringify(data), 'utf8');
    return filePath;
  };
  const validBase = {
    schema: 'siso.twin-fixture/1',
    block: 'booking',
    version: '0.1.0',
    syntheticOnly: true,
    upstream: 'calcom/cal.com',
    availability: [],
    appointments: [],
    deposits: [],
  };
  const validAvail = {
    id: 'avail-1',
    resourceId: 'res-1',
    startUtc: '2026-12-26T08:00:00Z',
    endUtc: '2026-12-26T10:00:00Z',
    active: true,
  };
  const validApt = {
    id: 'apt-1',
    resourceId: 'res-1',
    contactRef: 'contact-1',
    startUtc: '2026-12-26T08:00:00Z',
    endUtc: '2026-12-26T09:00:00Z',
    status: 'booked',
    deposit: null,
    depositStatus: 'none',
    idempotencyKey: 'seed-1',
    createdAt: '2026-12-20T08:00:00Z',
    cancelledAt: null,
  };
  const validDep = {
    id: 'dep-1',
    appointmentId: 'apt-1',
    amountMinor: '1000',
    currency: 'USD',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    idempotencyKey: 'seed-dep-1',
    capturedAt: '2026-12-20T09:00:00Z',
  };

  assert.throws(() => loadBookingTwinFixture(writeFixture('arr.json', [])), hasErr('BAD_INPUT', 'JSON object'));
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('bad-schema.json', { ...validBase, schema: 'wrong/1' })),
    hasErr('BAD_INPUT', 'unexpected booking twin fixture schema or block id.'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('not-synth.json', { ...validBase, syntheticOnly: false })),
    hasErr('BAD_INPUT', 'syntheticOnly=true'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('missing-avail.json', { ...validBase, availability: 'bad' })),
    hasErr('BAD_INPUT', 'availability, appointments, and deposits'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('bad-ver.json', { ...validBase, version: '' })),
    hasErr('BAD_INPUT', 'fixture.version'),
  );

  // Availability decoder checks
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('avail-active.json', { ...validBase, availability: [{ ...validAvail, active: 'yes' }] })),
    hasErr('UPSTREAM', 'availability[0].active'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('avail-id.json', { ...validBase, availability: [{ ...validAvail, id: '' }] })),
    hasErr('BAD_INPUT', 'availability[0].id'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('avail-res.json', { ...validBase, availability: [{ ...validAvail, resourceId: '' }] })),
    hasErr('BAD_INPUT', 'availability[0].resourceId'),
  );

  // Appointment decoder checks (including null deposit and zero-amount deposit)
  const loadedNullable = loadBookingTwinFixture(writeFixture('apt-null-dep.json', {
    ...validBase,
    appointments: [validApt, { ...validApt, id: 'apt-2', deposit: { amountMinor: '0', currency: 'USD' }, idempotencyKey: 'seed-2' }],
    deposits: [validDep],
  }));
  assert.equal(loadedNullable.appointments[0]?.deposit, null);
  assert.deepEqual(loadedNullable.appointments[1]?.deposit, { amountMinor: '0', currency: 'USD' });
  assert.deepEqual(loadedNullable.deposits[0], validDep);

  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-status.json', { ...validBase, appointments: [{ ...validApt, status: 'hold' }] })),
    hasErr('UPSTREAM', 'appointments[0].status'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-dep-status.json', { ...validBase, appointments: [{ ...validApt, depositStatus: 'refunded' }] })),
    hasErr('UPSTREAM', 'appointments[0].depositStatus'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-cancel-at.json', { ...validBase, appointments: [{ ...validApt, cancelledAt: 'bad' }] })),
    hasErr('BAD_INPUT', 'appointments[0].cancelledAt'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-id.json', { ...validBase, appointments: [{ ...validApt, id: '' }] })),
    hasErr('BAD_INPUT', 'appointments[0].id'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-res.json', { ...validBase, appointments: [{ ...validApt, resourceId: '' }] })),
    hasErr('BAD_INPUT', 'appointments[0].resourceId'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-contact.json', { ...validBase, appointments: [{ ...validApt, contactRef: '' }] })),
    hasErr('BAD_INPUT', 'appointments[0].contactRef'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-key.json', { ...validBase, appointments: [{ ...validApt, idempotencyKey: 'bad key!' }] })),
    hasErr('BAD_INPUT', 'idempotencyKey must be 1..128 chars'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('apt-created.json', { ...validBase, appointments: [{ ...validApt, createdAt: 123 }] })),
    hasErr('BAD_INPUT', 'appointments[0].createdAt must be a UTC ISO-8601 string.'),
  );

  // Deposit decoder checks
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('dep-zero.json', { ...validBase, deposits: [{ ...validDep, amountMinor: '0' }] })),
    hasErr('BAD_INPUT', 'strictly greater than zero'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('dep-wire.json', { ...validBase, deposits: [{ ...validDep, wire: 'float' }] })),
    hasErr('UPSTREAM', 'deposits[0].wire'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('dep-ledger.json', { ...validBase, deposits: [{ ...validDep, ledgerSync: 'skip' }] })),
    hasErr('UPSTREAM', 'deposits[0].ledgerSync'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('dep-apt.json', { ...validBase, deposits: [{ ...validDep, appointmentId: '' }] })),
    hasErr('BAD_INPUT', 'deposits[0].appointmentId'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('dep-key.json', { ...validBase, deposits: [{ ...validDep, idempotencyKey: '' }] })),
    hasErr('BAD_INPUT', 'idempotencyKey must be 1..128 chars'),
  );
  assert.throws(
    () => loadBookingTwinFixture(writeFixture('dep-at.json', { ...validBase, deposits: [{ ...validDep, capturedAt: 'bad' }] })),
    hasErr('BAD_INPUT', 'deposits[0].capturedAt'),
  );
});

test('twin mode seeds existing deposit idempotency keys and increments sequence from fixture size', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'booking-dep-seed-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const seedDep: DepositReceipt = {
    id: 'dep-seed-1',
    appointmentId: 'apt-101',
    amountMinor: '2500',
    currency: 'USD',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    idempotencyKey: 'seed-dep-101',
    capturedAt: '2026-12-20T10:05:00Z',
  };
  const fixturePath = join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({
    schema: 'siso.twin-fixture/1',
    block: 'booking',
    version: '0.1.0',
    syntheticOnly: true,
    upstream: 'calcom/cal.com',
    availability: [{
      id: 'avail-1',
      resourceId: 'resource-room-a',
      startUtc: '2026-12-26T08:00:00Z',
      endUtc: '2026-12-26T12:00:00Z',
      active: true,
    }],
    appointments: [{
      id: 'apt-101',
      resourceId: 'resource-room-a',
      contactRef: 'contact-1',
      startUtc: '2026-12-26T08:00:00Z',
      endUtc: '2026-12-26T09:00:00Z',
      status: 'booked',
      deposit: { amountMinor: '2500', currency: 'USD' },
      depositStatus: 'captured',
      idempotencyKey: 'seed-apt-101',
      createdAt: '2026-12-20T10:00:00Z',
      cancelledAt: null,
    }],
    deposits: [seedDep],
  }), 'utf8');

  const twin = createBookingTwin({ fixturePath, now: () => '2026-12-25T10:00:00Z' });
  const replay = await twin.captureDeposit(WRITER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2500', currency: 'USD' },
    idempotencyKey: 'seed-dep-101',
  });
  assert.deepEqual(replay, seedDep);
  await assert.rejects(() => twin.captureDeposit(WRITER, {
    appointmentId: 'apt-101',
    amount: { amountMinor: '2600', currency: 'USD' },
    idempotencyKey: 'seed-dep-101',
  }), hasErr('IDEMPOTENCY_CONFLICT', 'reused for another deposit'));

  const apt2 = await twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-2',
    startUtc: '2026-12-26T09:00:00Z',
    endUtc: '2026-12-26T10:00:00Z',
    deposit: { amountMinor: '1000', currency: 'USD' },
    idempotencyKey: 'idem-apt-2',
  });
  const dep2 = await twin.captureDeposit(WRITER, {
    appointmentId: apt2.id,
    amount: { amountMinor: '1000', currency: 'USD' },
    idempotencyKey: 'idem-dep-2',
  });
  assert.equal(dep2.id, 'dep-2');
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

  // List availability sorts by resourceId first, then startUtc
  await twin.setAvailability(FULL, {
    id: 'avail-room-b-early',
    resourceId: 'resource-room-b',
    startUtc: '2026-12-25T08:00:00Z',
    endUtc: '2026-12-25T12:00:00Z',
  });
  const allAvail = await twin.listAvailability(READER);
  assert.deepEqual(allAvail.map((w) => w.id), [
    'avail-room-a-01',
    'avail-room-a-02',
    'avail-room-b-early',
    'avail-room-b-01',
  ]);
  assert.equal(allAvail[2]?.active, true);

  // Availability coverage handles unsorted nested spans, exact boundary endUtc, and gaps
  await twin.setAvailability(FULL, {
    id: 'avail-room-c-outer',
    resourceId: 'resource-room-c',
    startUtc: '2026-12-26T08:00:00Z',
    endUtc: '2026-12-26T18:00:00Z',
  });
  await twin.setAvailability(FULL, {
    id: 'avail-room-c-inner',
    resourceId: 'resource-room-c',
    startUtc: '2026-12-26T09:00:00Z',
    endUtc: '2026-12-26T10:00:00Z',
  });
  await twin.setAvailability(FULL, {
    id: 'avail-room-c-after-gap',
    resourceId: 'resource-room-c',
    startUtc: '2026-12-26T19:00:00Z',
    endUtc: '2026-12-26T21:00:00Z',
  });
  const exactEdge = await twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-c',
    contactRef: 'contact-synthetic-edge',
    startUtc: '2026-12-26T08:00:00Z',
    endUtc: '2026-12-26T18:00:00Z',
    idempotencyKey: 'idem-edge-exact',
  });
  assert.equal(exactEdge.id, 'apt-103');
  assert.deepEqual(events[0], {
    topic: 'booking.appointment.booked',
    idempotencyKey: 'idem-edge-exact',
    payload: {
      appointmentId: 'apt-103',
      resourceId: 'resource-room-c',
      contactRef: 'contact-synthetic-edge',
      startUtc: '2026-12-26T08:00:00Z',
      endUtc: '2026-12-26T18:00:00Z',
    },
  });
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-c',
    contactRef: 'contact-synthetic-gap',
    startUtc: '2026-12-26T17:30:00Z',
    endUtc: '2026-12-26T19:30:00Z',
    idempotencyKey: 'idem-gap',
  }), hasCode('CONFLICT'));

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
    }), hasErr('CONFLICT', 'apt-101'));
  }

  // Input validation labels
  await assert.rejects(() => twin.setAvailability(FULL, {
    resourceId: '   ',
    startUtc: '2026-12-26T08:00:00Z',
    endUtc: '2026-12-26T09:00:00Z',
  }), hasErr('BAD_INPUT', 'resourceId must be a non-empty string.'));
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: '',
    contactRef: 'contact-synthetic-09',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    idempotencyKey: 'idem-bad-res',
  }), hasErr('BAD_INPUT', 'resourceId'));
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: '',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    idempotencyKey: 'idem-bad-contact',
  }), hasErr('BAD_INPUT', 'contactRef'));
  await assert.rejects(() => twin.cancelAppointment(WRITER, ''), hasErr('BAD_INPUT', 'appointmentId'));
  await assert.rejects(() => twin.cancelAppointment(WRITER, 'apt-101', '   '), hasErr('BAD_INPUT', 'reason'));

  // Invalid UTC timestamp / reversed interval / unavailable window
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-09',
    startUtc: '2026-02-30T09:00:00Z',
    endUtc: '2026-02-30T10:00:00Z',
    idempotencyKey: 'idem-bad-date',
  }), hasErr('BAD_INPUT', 'startUtc'));
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-09',
    startUtc: '2026-12-26T12:00:00Z',
    endUtc: '2026-02-30T12:00:00Z',
    idempotencyKey: 'idem-bad-end-date',
  }), hasErr('BAD_INPUT', 'endUtc'));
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
  assert.deepEqual(booked, {
    id: 'apt-104',
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-03',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    status: 'booked',
    deposit: { amountMinor: '3000', currency: 'USD' },
    depositStatus: 'pending',
    idempotencyKey: 'idem-book-103',
    createdAt: '2026-12-25T10:00:00Z',
    cancelledAt: null,
  });
  assert.deepEqual(events[1], {
    topic: 'booking.appointment.booked',
    idempotencyKey: 'idem-book-103',
    payload: {
      appointmentId: 'apt-104',
      resourceId: 'resource-room-a',
      contactRef: 'contact-synthetic-03',
      startUtc: '2026-12-26T10:00:00Z',
      endUtc: '2026-12-26T11:00:00Z',
      deposit: { amountMinor: '3000', currency: 'USD' },
      wire: 'int-string+iso4217',
    },
  });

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
  assert.equal(updated.id, 'avail-room-a-02');
  assert.equal(updated.active, true);
  const autoAvail = await twin.setAvailability(FULL, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T12:00:00Z',
    endUtc: '2026-12-27T15:00:00Z',
  });
  assert.equal(autoAvail.id, 'avail-4');
  assert.equal(autoAvail.active, true);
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
  assert.deepEqual(cancelled, {
    ...booked,
    status: 'cancelled',
    cancelledAt: '2026-12-25T10:00:00Z',
  });
  const cancelledAgain = await twin.cancelAppointment(WRITER, booked.id);
  assert.equal(cancelledAgain.status, 'cancelled');
  const cancelEvents = events.filter((e) => e.topic === 'booking.appointment.cancelled');
  assert.deepEqual(cancelEvents, [{
    topic: 'booking.appointment.cancelled',
    idempotencyKey: `cancel:${booked.id}`,
    payload: {
      appointmentId: booked.id,
      resourceId: booked.resourceId,
      startUtc: booked.startUtc,
      endUtc: booked.endUtc,
      reason: 'customer requested move',
    },
  }]);

  // Cancelling without reason omits reason from event payload
  await twin.cancelAppointment(WRITER, roomB.id);
  const noReasonEvent = events.at(-1);
  assert.equal(noReasonEvent?.topic, 'booking.appointment.cancelled');
  assert.equal('reason' in (noReasonEvent?.payload ?? {}), false);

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

  // Invalid clock surfaces 'clock' label in bookAppointment and cancelAppointment
  const badClockTwin = createBookingTwin({ now: () => 'not-a-utc-timestamp' });
  await assert.rejects(() => badClockTwin.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-bad-clock',
    startUtc: '2026-12-26T10:00:00Z',
    endUtc: '2026-12-26T11:00:00Z',
    idempotencyKey: 'idem-bad-clock',
  }), hasErr('BAD_INPUT', 'clock'));
  await assert.rejects(() => badClockTwin.cancelAppointment(WRITER, 'apt-101'), hasErr('BAD_INPUT', 'clock'));
});

test('twin mode deduplicates idempotency keys, rejects mismatches, and posts integer-minor deposits', async () => {
  const events: BookingOutboxEvent[] = [];
  const twin = createBookingAdapter({
    mode: 'twin',
    now: () => '2026-12-25T11:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  // Seeded appointment idempotency replay and deposit currency conflict checks
  const seedReplay = await twin.bookAppointment(WRITER, SEED_APT_101);
  assert.equal(seedReplay.id, 'apt-101');
  assert.equal(events.length, 0);
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    ...SEED_APT_101,
    deposit: { amountMinor: '2500', currency: 'EUR' },
  }), hasCode('IDEMPOTENCY_CONFLICT'));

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
  await assert.rejects(() => twin.bookAppointment(WRITER, {
    ...input,
    deposit: { amountMinor: '4000', currency: 'EUR' },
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
  assert.deepEqual(d1, {
    id: 'dep-1',
    appointmentId: 'apt-101',
    amountMinor: '2500',
    currency: 'USD',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    idempotencyKey: 'idem-dep-101',
    capturedAt: '2026-12-25T11:00:00Z',
  });
  assert.deepEqual(d2, d1);

  const paymentEvents = events.filter((e) => e.topic === 'booking.payment.captured');
  assert.deepEqual(paymentEvents, [{
    topic: 'booking.payment.captured',
    idempotencyKey: 'idem-dep-101',
    payload: {
      depositId: 'dep-1',
      appointmentId: 'apt-101',
      amountMinor: '2500',
      currency: 'USD',
      wire: 'int-string+iso4217',
      ledgerSync: 'post-journal',
    },
  }]);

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

  const calls: Array<{
    readonly url: string;
    readonly method: string;
    readonly contentType: string | null;
    readonly apiVersion: string | null;
    readonly auth: string | null;
    readonly key: string | null;
    readonly body: unknown;
  }> = [];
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

  type LiveMode =
    | 'ok'
    | 'conflict'
    | 'auth'
    | 'not-found'
    | 'bad'
    | 'upstream'
    | 'upstream-plain'
    | 'timeout'
    | 'bad-avail-shape'
    | 'bad-avail-item'
    | 'bad-avail-single'
    | 'bad-apt'
    | 'bad-dep';
  let mode: LiveMode = 'ok';
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const reqHeaders = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      contentType: reqHeaders.get('content-type'),
      apiVersion: reqHeaders.get('cal-api-version'),
      auth: reqHeaders.get('authorization'),
      key: reqHeaders.get('idempotency-key'),
      body: bodyText === undefined ? undefined : JSON.parse(bodyText),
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
    if (mode === 'upstream-plain') return new Response('plain text error', { status: 502 });
    if (mode === 'bad-avail-shape') return new Response(JSON.stringify({ availability: 'nope' }), { status: 200 });
    if (mode === 'bad-avail-item') {
      return new Response(JSON.stringify({
        availability: [{
          id: 'avail-bad',
          resourceId: 'resource-room-a',
          startUtc: '2026-12-26T08:00:00Z',
          endUtc: '2026-12-26T18:00:00Z',
          active: 'yes',
        }],
      }), { status: 200 });
    }
    if (mode === 'bad-avail-single') {
      return new Response(JSON.stringify({
        id: 'avail-bad',
        resourceId: 'resource-room-a',
        startUtc: '2026-12-26T08:00:00Z',
        endUtc: '2026-12-26T18:00:00Z',
        active: 'yes',
      }), { status: 200 });
    }
    if (mode === 'bad-apt') {
      return new Response(JSON.stringify({ ...liveApt, status: 'unknown' }), { status: 200 });
    }
    if (mode === 'bad-dep') {
      return new Response(JSON.stringify({ ...liveReceipt, wire: 'float' }), { status: 200 });
    }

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
  assert.equal(calls[0]?.url, 'https://cal.example.test/v2/availability?resourceId=resource-room-a');
  assert.equal(calls[0]?.body, undefined);

  const setRes = await live.setAvailability(SCHEDULER, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T18:00:00Z',
  });
  assert.equal(setRes.id, 'avail-live-2');
  assert.deepEqual(calls[1]?.body, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T18:00:00Z',
    active: true,
  });

  const booked = await live.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    deposit: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-book-1',
  });
  assert.equal(booked.id, 'apt-live-1');
  assert.deepEqual(calls[2]?.body, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    deposit: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-book-1',
  });

  const dep = await live.captureDeposit(WRITER, {
    appointmentId: 'apt-live-1',
    amount: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-dep-1',
  });
  assert.equal(dep.ledgerSync, 'post-journal');
  assert.deepEqual(calls[3]?.body, {
    amountMinor: '1500',
    currency: 'GBP',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    idempotencyKey: 'idem-live-dep-1',
  });

  const cancelled = await live.cancelAppointment(WRITER, 'apt-live-1', 'rescheduled');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(calls[4]?.method, 'POST');
  assert.deepEqual(calls[4]?.body, { reason: 'rescheduled' });

  const cancelledNoReason = await live.cancelAppointment(WRITER, 'apt-live-1');
  assert.equal(cancelledNoReason.status, 'cancelled');
  assert.deepEqual(calls[5]?.body, {});

  assert.deepEqual(events, [
    {
      topic: 'booking.appointment.booked',
      idempotencyKey: 'idem-live-book-1',
      payload: {
        appointmentId: 'apt-live-1',
        resourceId: 'resource-room-a',
        contactRef: 'contact-synthetic-live',
        startUtc: '2026-12-26T15:00:00Z',
        endUtc: '2026-12-26T16:00:00Z',
        deposit: { amountMinor: '1500', currency: 'GBP' },
        wire: 'int-string+iso4217',
      },
    },
    {
      topic: 'booking.payment.captured',
      idempotencyKey: 'idem-live-dep-1',
      payload: {
        depositId: 'dep-live-1',
        appointmentId: 'apt-live-1',
        amountMinor: '1500',
        currency: 'GBP',
        wire: 'int-string+iso4217',
        ledgerSync: 'post-journal',
      },
    },
    {
      topic: 'booking.appointment.cancelled',
      idempotencyKey: 'cancel:apt-live-1',
      payload: {
        appointmentId: 'apt-live-1',
        resourceId: 'resource-room-a',
        startUtc: '2026-12-26T15:00:00Z',
        endUtc: '2026-12-26T16:00:00Z',
        reason: 'rescheduled',
      },
    },
    {
      topic: 'booking.appointment.cancelled',
      idempotencyKey: 'cancel:apt-live-1',
      payload: {
        appointmentId: 'apt-live-1',
        resourceId: 'resource-room-a',
        startUtc: '2026-12-26T15:00:00Z',
        endUtc: '2026-12-26T16:00:00Z',
      },
    },
  ]);

  assert.ok(calls.every((c) => c.contentType === 'application/json'));
  assert.ok(calls.every((c) => c.apiVersion === '2024-08-13'));
  assert.ok(calls.every((c) => c.auth === 'Bearer synthetic-cal-token'));
  assert.equal(calls[2]?.key, 'idem-live-book-1');
  assert.equal(calls[3]?.key, 'idem-live-dep-1');

  // Guard rejects invalid inputs before touching network
  const countBefore = calls.length;
  await assert.rejects(() => live.setAvailability(SCHEDULER, {
    resourceId: '',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T18:00:00Z',
  }), hasErr('BAD_INPUT', 'resourceId'));
  await assert.rejects(() => live.bookAppointment(WRITER, {
    resourceId: '',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    idempotencyKey: 'idem-live-bad-res',
  }), hasErr('BAD_INPUT', 'resourceId'));
  await assert.rejects(() => live.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: '',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    idempotencyKey: 'idem-live-bad-contact',
  }), hasErr('BAD_INPUT', 'contactRef'));
  await assert.rejects(() => live.cancelAppointment(WRITER, ''), hasErr('BAD_INPUT', 'appointmentId'));
  await assert.rejects(() => live.captureDeposit(WRITER, {
    appointmentId: '',
    amount: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-bad-apt-id',
  }), hasErr('BAD_INPUT', 'appointmentId'));
  await assert.rejects(() => live.captureDeposit(WRITER, {
    appointmentId: 'apt-live-1',
    amount: { amountMinor: '0', currency: 'GBP' },
    idempotencyKey: 'idem-live-zero',
  }), hasErr('BAD_INPUT', 'strictly greater than zero'));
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
  }), hasErr('CONFLICT', 'failed booking appointment (HTTP 409: slot already booked)'));
  mode = 'auth';
  await assert.rejects(() => live.listAvailability(READER), hasErr('DENIED', 'failed listing availability (HTTP 401: bad token)'));
  mode = 'not-found';
  await assert.rejects(() => live.cancelAppointment(WRITER, 'apt-missing'), hasErr('NOT_FOUND', 'failed cancelling appointment (HTTP 404: missing)'));
  mode = 'bad';
  await assert.rejects(() => live.setAvailability(SCHEDULER, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T18:00:00Z',
  }), hasErr('BAD_INPUT', 'failed setting availability (HTTP 422: invalid payload)'));
  await assert.rejects(() => live.captureDeposit(WRITER, {
    appointmentId: 'apt-live-1',
    amount: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-dep-bad',
  }), hasErr('BAD_INPUT', 'failed capturing deposit (HTTP 422: invalid payload)'));
  mode = 'upstream';
  await assert.rejects(() => live.listAvailability(READER), hasErr('UPSTREAM', '(HTTP 502: cal error)'));
  mode = 'upstream-plain';
  await assert.rejects(() => live.listAvailability(READER), (err: unknown) =>
    err instanceof BookingAdapterError
    && err.code === 'UPSTREAM'
    && err.message.endsWith('(HTTP 502)'),
  );
  mode = 'bad-avail-shape';
  await assert.rejects(() => live.listAvailability(READER), hasErr('UPSTREAM', 'availability response missing array.'));
  mode = 'bad-avail-item';
  await assert.rejects(() => live.listAvailability(READER), hasErr('UPSTREAM', 'availability[0].active'));
  mode = 'bad-avail-single';
  await assert.rejects(() => live.setAvailability(SCHEDULER, {
    resourceId: 'resource-room-a',
    startUtc: '2026-12-27T08:00:00Z',
    endUtc: '2026-12-27T18:00:00Z',
  }), hasErr('UPSTREAM', 'availability.active'));
  mode = 'bad-apt';
  await assert.rejects(() => live.bookAppointment(WRITER, {
    resourceId: 'resource-room-a',
    contactRef: 'contact-synthetic-live',
    startUtc: '2026-12-26T15:00:00Z',
    endUtc: '2026-12-26T16:00:00Z',
    idempotencyKey: 'idem-live-bad-apt',
  }), hasErr('UPSTREAM', 'appointment.status'));
  await assert.rejects(() => live.cancelAppointment(WRITER, 'apt-live-1'), hasErr('UPSTREAM', 'appointment.status'));
  mode = 'bad-dep';
  await assert.rejects(() => live.captureDeposit(WRITER, {
    appointmentId: 'apt-live-1',
    amount: { amountMinor: '1500', currency: 'GBP' },
    idempotencyKey: 'idem-live-bad-dep',
  }), hasErr('UPSTREAM', 'deposit.wire'));
  mode = 'timeout';
  await assert.rejects(() => live.listAvailability(READER), (e: unknown) => e instanceof Error && e.name === 'TimeoutError');
});
