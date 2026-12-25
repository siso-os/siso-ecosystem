// Unit tests for live-video adapter (twin fixture, RBAC, consent-gated egress, terminal locks, Twirp live mode).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findSecrets } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';
import {
  DEFAULT_LIVE_VIDEO_FIXTURE_PATH,
  LiveVideoAdapterError,
  createLiveVideoAdapter,
  createLiveVideoTwin,
  loadLiveVideoTwinFixture,
  type AppointmentBookedEvent,
  type LiveVideoErrorCode,
  type LiveVideoOutboxEvent,
  type LiveVideoPort,
  type LiveVideoTwinFixture,
} from './live-video-adapter.ts';

const JOINER: ActorContext = { seatId: 'seat-join', capabilities: ['rooms.join'] };
const RECORDER: ActorContext = { seatId: 'seat-record', capabilities: ['rooms.record'] };
const FULL: ActorContext = { seatId: 'seat-full', capabilities: ['rooms.join', 'rooms.record'] };
const NONE: ActorContext = { seatId: 'seat-none', capabilities: [] };

const TOKEN_ENV = 'SISO_LIVE_VIDEO_TEST_TOKEN';
const FAKE_API_TOKEN = 'test-livekit-api-token-placeholder';

const hasErr = (code: LiveVideoErrorCode, snippet?: string) => (err: unknown): boolean =>
  err instanceof LiveVideoAdapterError
  && err.name === 'LiveVideoAdapterError'
  && err.code === code
  && (snippet === undefined || err.message.includes(snippet));

function makeBookedEvent(overrides: Partial<AppointmentBookedEvent['payload']> = {}, key = 'evt-apt-301'): AppointmentBookedEvent {
  return {
    topic: 'booking.appointment.booked',
    idempotencyKey: key,
    payload: {
      appointmentId: 'apt-301',
      resourceId: 'resource-room-a',
      contactRef: 'contact-synthetic-01@example.com',
      startUtc: '2026-12-26T09:00:00Z',
      endUtc: '2026-12-26T10:00:00Z',
      ...overrides,
    },
  };
}

function makeClock(times: readonly string[]): () => string {
  let idx = 0;
  return (): string => {
    const val = times[Math.min(idx, times.length - 1)] ?? '2026-12-25T09:00:00Z';
    idx += 1;
    return val;
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeEnv(t: test.TestContext, value: string | undefined): void {
  const prev = process.env[TOKEN_ENV];
  if (value === undefined) {
    Reflect.deleteProperty(process.env, TOKEN_ENV);
  } else {
    process.env[TOKEN_ENV] = value;
  }
  t.after(() => {
    if (prev === undefined) {
      Reflect.deleteProperty(process.env, TOKEN_ENV);
    } else {
      process.env[TOKEN_ENV] = prev;
    }
  });
}

function withFakeSecret(prefix: string): string {
  return `${prefix}_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;
}

test('loadLiveVideoTwinFixture loads synthetic fixture with @example.com refs and zero secrets', () => {
  const fixture: LiveVideoTwinFixture = loadLiveVideoTwinFixture(DEFAULT_LIVE_VIDEO_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'live-video');
  assert.equal(fixture.version, '0.1.0');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.upstream, 'livekit/livekit');
  assert.equal(fixture.rooms.length, 3);
  assert.equal(fixture.rooms[0]?.id, 'room-consult-101');
  assert.equal(fixture.rooms[0]?.status, 'scheduled');
  assert.equal(fixture.rooms[0]?.hostRef, 'host-synthetic-01@example.com');
  assert.equal(fixture.rooms[0]?.metadata, 'Synthetic clinic consultation');
  assert.equal(fixture.rooms[1]?.kind, 'class');
  assert.equal(fixture.rooms[1]?.status, 'active');
  assert.equal(fixture.rooms[2]?.status, 'ended');
  assert.equal(fixture.rooms[2]?.durationSeconds, 2100);
  assert.equal(fixture.rooms[2]?.recording?.status, 'stopped');
  assert.equal(fixture.rooms[2]?.recording?.outputPath, 'recordings/consult-apt-102.mp4');
  assert.equal(fixture.rooms[2]?.recording?.consentGiven, true);
  assert.equal(findSecrets(JSON.stringify(fixture)).length, 0);
});

test('loadLiveVideoTwinFixture rejects malformed, non-synthetic, secret, and invalid room fixtures', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'live-video-fixture-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (name: string, payload: unknown): string => {
    const file = join(dir, name);
    writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
    return file;
  };
  const validRoom = {
    id: 'room-1',
    name: 'consult-1',
    kind: 'consultation',
    status: 'scheduled',
    appointmentId: null,
    hostRef: 'host@example.com',
    maxParticipants: 2,
    participantRefs: [],
    emptyTimeoutSeconds: 300,
    recording: null,
    createdAt: '2026-12-25T08:00:00Z',
    startedAt: null,
    endedAt: null,
    durationSeconds: null,
    metadata: '',
  };
  const base = {
    schema: 'siso.twin-fixture/1',
    block: 'live-video',
    version: '0.1.0',
    syntheticOnly: true,
    upstream: 'livekit/livekit',
    rooms: [validRoom],
  };

  assert.throws(() => loadLiveVideoTwinFixture(write('arr.json', [])), hasErr('BAD_INPUT', 'JSON object'));
  assert.throws(() => loadLiveVideoTwinFixture(write('schema.json', { ...base, schema: 'wrong' })), hasErr('BAD_INPUT', 'schema or block'));
  assert.throws(() => loadLiveVideoTwinFixture(write('block.json', { ...base, block: 'booking' })), hasErr('BAD_INPUT', 'schema or block'));
  assert.throws(() => loadLiveVideoTwinFixture(write('upstream.json', { ...base, upstream: 'other/repo' })), hasErr('BAD_INPUT', 'livekit/livekit'));
  assert.throws(() => loadLiveVideoTwinFixture(write('synth.json', { ...base, syntheticOnly: false })), hasErr('BAD_INPUT', 'syntheticOnly'));
  assert.throws(() => loadLiveVideoTwinFixture(write('rooms.json', { ...base, rooms: 'nope' })), hasErr('BAD_INPUT', 'rooms array'));
  assert.throws(() => loadLiveVideoTwinFixture(write('ver.json', { ...base, version: '  ' })), hasErr('BAD_INPUT', 'fixture.version'));
  assert.throws(
    () => loadLiveVideoTwinFixture(write('secret.json', { ...base, version: withFakeSecret('ghp') })),
    hasErr('BAD_INPUT', 'fixture contains secret-shaped'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-id.json', { ...base, rooms: [{ ...validRoom, id: 'bad id' }] })),
    hasErr('BAD_INPUT', 'rooms[0].id'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-nm.json', { ...base, rooms: [{ ...validRoom, name: 'bad name' }] })),
    hasErr('BAD_INPUT', 'rooms[0].name'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-hr.json', { ...base, rooms: [{ ...validRoom, hostRef: 'bad ref!' }] })),
    hasErr('BAD_INPUT', 'rooms[0].hostRef'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-mp.json', { ...base, rooms: [{ ...validRoom, maxParticipants: 1 }] })),
    hasErr('BAD_INPUT', 'rooms[0].maxParticipants'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-p0.json', { ...base, rooms: [{ ...validRoom, participantRefs: ['bad ref!'] }] })),
    hasErr('BAD_INPUT', 'rooms[0].participantRefs[0]'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-et.json', { ...base, rooms: [{ ...validRoom, emptyTimeoutSeconds: 10 }] })),
    hasErr('BAD_INPUT', 'rooms[0].emptyTimeoutSeconds'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-du.json', { ...base, rooms: [{ ...validRoom, durationSeconds: -1 }] })),
    hasErr('BAD_INPUT', 'rooms[0].durationSeconds'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-md.json', { ...base, rooms: [{ ...validRoom, metadata: 'm'.repeat(1_025) }] })),
    hasErr('BAD_INPUT', 'metadata'),
  );
  const validActiveRec = loadLiveVideoTwinFixture(write('ok-act-rec.json', {
    ...base,
    rooms: [{
      ...validRoom,
      status: 'active',
      recording: {
        egressId: 'e-act',
        status: 'active',
        outputPath: 'rec/act.mp4',
        consentGiven: true,
        startedAt: '2026-12-25T08:00:00Z',
        stoppedAt: null,
      },
    }],
  }));
  assert.equal(validActiveRec.rooms[0]?.recording?.stoppedAt, null);
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-rec-st.json', {
      ...base,
      rooms: [{
        ...validRoom,
        recording: {
          egressId: 'e-1',
          status: 'active',
          outputPath: 'rec/a.mp4',
          consentGiven: true,
          startedAt: 'bad-ts',
          stoppedAt: null,
        },
      }],
    })),
    hasErr('BAD_INPUT', 'rooms[0].recording.startedAt'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-rec-sp.json', {
      ...base,
      rooms: [{
        ...validRoom,
        recording: {
          egressId: 'e-1',
          status: 'stopped',
          outputPath: 'rec/a.mp4',
          consentGiven: true,
          startedAt: '2026-12-25T08:00:00Z',
          stoppedAt: 'bad-ts',
        },
      }],
    })),
    hasErr('BAD_INPUT', 'rooms[0].recording.stoppedAt'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-rec-op.json', {
      ...base,
      rooms: [{
        ...validRoom,
        recording: {
          egressId: 'e-1',
          status: 'stopped',
          outputPath: '../escape.mp4',
          consentGiven: true,
          startedAt: '2026-12-25T08:00:00Z',
          stoppedAt: null,
        },
      }],
    })),
    hasErr('BAD_INPUT', 'outputPath'),
  );
  assert.throws(() => loadLiveVideoTwinFixture(write('r-obj.json', { ...base, rooms: ['x'] })), hasErr('BAD_INPUT', 'rooms[0] must be an object'));
  assert.throws(() => loadLiveVideoTwinFixture(write('r-stat.json', { ...base, rooms: [{ ...validRoom, status: 'bad' }] })), hasErr('BAD_INPUT', 'status'));
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-p.json', { ...base, rooms: [{ ...validRoom, participantRefs: 'x' }] })),
    hasErr('BAD_INPUT', 'participantRefs'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-rec-obj.json', { ...base, rooms: [{ ...validRoom, recording: 'x' }] })),
    hasErr('BAD_INPUT', 'recording must be an object'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-rec-stat.json', {
      ...base,
      rooms: [{
        ...validRoom,
        recording: {
          egressId: 'e-1',
          status: 'paused',
          outputPath: 'rec/a.mp4',
          consentGiven: true,
          startedAt: '2026-12-25T08:00:00Z',
          stoppedAt: null,
        },
      }],
    })),
    hasErr('BAD_INPUT', 'recording.status'),
  );
  assert.throws(
    () => loadLiveVideoTwinFixture(write('r-rec-consent.json', {
      ...base,
      rooms: [{
        ...validRoom,
        recording: {
          egressId: 'e-1',
          status: 'active',
          outputPath: 'rec/a.mp4',
          consentGiven: false,
          startedAt: '2026-12-25T08:00:00Z',
          stoppedAt: null,
        },
      }],
    })),
    hasErr('BAD_INPUT', 'consentGiven'),
  );
  const validWithOpt = loadLiveVideoTwinFixture(write('ok-opt.json', {
    ...base,
    rooms: [{
      ...validRoom,
      appointmentId: 'apt-9',
      startedAt: '2026-12-25T08:05:00Z',
      endedAt: '2026-12-25T08:15:00Z',
      durationSeconds: 600,
      recording: {
        egressId: 'e-1',
        status: 'stopped',
        outputPath: 'rec/a.mp4',
        consentGiven: true,
        startedAt: '2026-12-25T08:06:00Z',
        stoppedAt: '2026-12-25T08:14:00Z',
      },
    }],
  }));
  assert.equal(validWithOpt.rooms[0]?.appointmentId, 'apt-9');
  assert.equal(validWithOpt.rooms[0]?.durationSeconds, 600);
});

test('twin mode enforces strict RBAC across rooms.join and rooms.record', async () => {
  const port: LiveVideoPort = createLiveVideoTwin();
  await assert.rejects(() => port.listRooms(NONE), hasErr('DENIED', 'rooms.join'));
  await assert.rejects(() => port.getRoom(NONE, 'room-consult-101'), hasErr('DENIED', 'rooms.join'));
  await assert.rejects(() => port.createRoom(RECORDER, { name: 'r-new', hostRef: 'h@example.com' }), hasErr('DENIED', 'rooms.join'));
  await assert.rejects(() => port.ingestAppointmentBooked(RECORDER, makeBookedEvent()), hasErr('DENIED', 'rooms.join'));
  await assert.rejects(
    () => port.issueJoinGrant(RECORDER, { roomId: 'room-consult-101', participantRef: 'p@example.com', role: 'participant' }),
    hasErr('DENIED', 'rooms.join'),
  );
  await assert.rejects(() => port.endRoom(RECORDER, 'room-consult-101'), hasErr('DENIED', 'rooms.join'));
  await assert.rejects(
    () => port.startRecording(JOINER, { roomId: 'room-class-201', outputPath: 'recordings/c.mp4', consentGiven: true }),
    hasErr('DENIED', 'rooms.record'),
  );
  await assert.rejects(() => port.stopRecording(JOINER, 'room-class-201'), hasErr('DENIED', 'rooms.record'));
});

test('twin mode lists rooms sorted, gets room, and rejects unknown rooms', async () => {
  const mode: AdapterMode = 'twin';
  const port = createLiveVideoAdapter({ mode });
  const listed = await port.listRooms(JOINER);
  assert.deepEqual(listed.map((r) => r.id), ['room-consult-102', 'room-consult-101', 'room-class-201']);
  const fetched = await port.getRoom(JOINER, 'room-consult-101');
  assert.equal(fetched.name, 'consult-apt-101');
  await assert.rejects(() => port.getRoom(JOINER, 'room-missing'), hasErr('NOT_FOUND', 'room-missing'));
  await assert.rejects(() => port.getRoom(JOINER, 'bad room name'), hasErr('BAD_INPUT', 'roomId'));
});

test('twin mode creates consultation and class rooms with defaults, validation, and secret checks', async () => {
  const port = createLiveVideoTwin({ now: makeClock(['2026-12-25T10:00:00Z', '2026-12-25T10:01:00Z']) });
  const consult = await port.createRoom(JOINER, { name: 'new-consult', hostRef: 'doc@example.com' });
  assert.equal(consult.id, 'room-4');
  assert.equal(consult.kind, 'consultation');
  assert.equal(consult.status, 'scheduled');
  assert.equal(consult.maxParticipants, 2);
  assert.equal(consult.emptyTimeoutSeconds, 300);
  assert.equal(consult.createdAt, '2026-12-25T10:00:00Z');
  assert.equal(consult.startedAt, null);
  assert.equal(consult.durationSeconds, null);
  assert.equal(consult.metadata, '');

  const cls = await port.createRoom(JOINER, {
    name: 'new-class',
    kind: 'class',
    hostRef: 'teacher@example.com',
    appointmentId: 'apt-900',
    emptyTimeoutSeconds: 600,
    metadata: 'Evening cohort',
  });
  assert.equal(cls.kind, 'class');
  assert.equal(cls.maxParticipants, 30);
  assert.equal(cls.appointmentId, 'apt-900');
  assert.equal(cls.emptyTimeoutSeconds, 600);
  assert.equal(cls.metadata, 'Evening cohort');
  const maxBound = await port.createRoom(JOINER, {
    name: 'bound-room',
    hostRef: 'teacher@example.com',
    maxParticipants: 100,
    emptyTimeoutSeconds: 86_400,
    metadata: 'a'.repeat(1_024),
  });
  assert.equal(maxBound.maxParticipants, 100);
  assert.equal(maxBound.emptyTimeoutSeconds, 86_400);
  assert.equal(maxBound.metadata.length, 1_024);
  const minBound = await port.createRoom(JOINER, {
    name: 'min-room',
    hostRef: 'teacher@example.com',
    maxParticipants: 2,
    emptyTimeoutSeconds: 30,
  });
  assert.equal(minBound.maxParticipants, 2);
  assert.equal(minBound.emptyTimeoutSeconds, 30);

  await assert.rejects(() => port.createRoom(JOINER, { name: 'new-consult', hostRef: 'doc@example.com' }), hasErr('CONFLICT', 'already exists'));
  await assert.rejects(() => port.createRoom(JOINER, { name: 'bad name', hostRef: 'doc@example.com' }), hasErr('BAD_INPUT', 'name'));
  await assert.rejects(() => port.createRoom(JOINER, { name: 'r-h', hostRef: 'bad ref!' }), hasErr('BAD_INPUT', 'hostRef'));
  await assert.rejects(
    () => port.createRoom(JOINER, { name: 'r-m1', hostRef: 'doc@example.com', maxParticipants: 1 }),
    hasErr('BAD_INPUT', 'maxParticipants'),
  );
  await assert.rejects(
    () => port.createRoom(JOINER, { name: 'r-m2', hostRef: 'doc@example.com', maxParticipants: 101 }),
    hasErr('BAD_INPUT', 'maxParticipants'),
  );
  await assert.rejects(
    () => port.createRoom(JOINER, { name: 'r-e1', hostRef: 'doc@example.com', emptyTimeoutSeconds: 29 }),
    hasErr('BAD_INPUT', 'emptyTimeoutSeconds'),
  );
  await assert.rejects(
    () => port.createRoom(JOINER, { name: 'r-e2', hostRef: 'doc@example.com', emptyTimeoutSeconds: 86_401 }),
    hasErr('BAD_INPUT', 'emptyTimeoutSeconds'),
  );
  await assert.rejects(
    () => port.createRoom(JOINER, { name: 'r-s', hostRef: 'doc@example.com', metadata: withFakeSecret('ghp') }),
    hasErr('BAD_INPUT', 'metadata contains secret-shaped'),
  );
  const badClockTwin = createLiveVideoTwin({ now: () => 'bad-clock' });
  await assert.rejects(() => badClockTwin.createRoom(FULL, { name: 'r-clk', hostRef: 'doc@example.com' }), hasErr('BAD_INPUT', 'clock'));
  await assert.rejects(
    () => badClockTwin.issueJoinGrant(FULL, { roomId: 'room-consult-101', participantRef: 'h@example.com', role: 'host' }),
    hasErr('BAD_INPUT', 'clock'),
  );
  await assert.rejects(
    () => badClockTwin.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'rec/c.mp4', consentGiven: true }),
    hasErr('BAD_INPUT', 'clock'),
  );
  await assert.rejects(() => badClockTwin.endRoom(FULL, 'room-consult-101'), hasErr('BAD_INPUT', 'clock'));
  const stopClockTwin = createLiveVideoTwin({ now: makeClock(['2026-12-25T09:00:00Z', 'bad-clock']) });
  await stopClockTwin.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'rec/s.mp4', consentGiven: true });
  await assert.rejects(() => stopClockTwin.stopRecording(FULL, 'room-class-201'), hasErr('BAD_INPUT', 'clock'));
  await assert.rejects(
    () => port.createRoom(JOINER, { name: 'r-ml', hostRef: 'doc@example.com', metadata: 'a'.repeat(1_025) }),
    hasErr('BAD_INPUT', 'metadata'),
  );
});

test('twin mode ingestAppointmentBooked is idempotent and validates topic, timestamps, and key binding', async () => {
  const port = createLiveVideoTwin({ now: makeClock(['2026-12-25T11:00:00Z']) });
  const first = await port.ingestAppointmentBooked(JOINER, makeBookedEvent({ kind: 'class', maxParticipants: 12, hostRef: 'coach@example.com' }));
  assert.equal(first.name, 'apt-apt-301');
  assert.equal(first.kind, 'class');
  assert.equal(first.maxParticipants, 12);
  assert.equal(first.hostRef, 'coach@example.com');
  assert.equal(first.appointmentId, 'apt-301');
  assert.match(first.metadata, /appointment:apt-301/);

  const replay = await port.ingestAppointmentBooked(JOINER, makeBookedEvent());
  assert.equal(replay.id, first.id);

  const sameAptNewKey = await port.ingestAppointmentBooked(JOINER, makeBookedEvent({}, 'evt-apt-301-retry'));
  assert.equal(sameAptNewKey.id, first.id);

  const defaultEvt = await port.ingestAppointmentBooked(JOINER, makeBookedEvent({ appointmentId: 'apt-302' }, 'evt-apt-302'));
  assert.equal(defaultEvt.kind, 'consultation');
  assert.equal(defaultEvt.hostRef, 'resource-room-a');

  const seededApt = await port.ingestAppointmentBooked(JOINER, makeBookedEvent({ appointmentId: 'apt-101' }, 'evt-seed-101'));
  assert.equal(seededApt.id, 'room-consult-101');
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ appointmentId: 'apt-999' }, 'evt-seed-101')),
    hasErr('CONFLICT', 'already bound'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ appointmentId: 'bad id' }, 'evt-bad-apt')),
    hasErr('BAD_INPUT', 'payload.appointmentId'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ resourceId: 'bad id' }, 'evt-bad-res')),
    hasErr('BAD_INPUT', 'payload.resourceId'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ contactRef: 'bad ref!' }, 'evt-bad-con')),
    hasErr('BAD_INPUT', 'payload.contactRef'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ endUtc: 'not-iso' }, 'evt-bad-end')),
    hasErr('BAD_INPUT', 'payload.endUtc'),
  );

  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ appointmentId: 'apt-303' }, 'evt-apt-301')),
    hasErr('CONFLICT', 'already bound'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, { ...makeBookedEvent(), topic: 'booking.appointment.cancelled' as 'booking.appointment.booked' }),
    hasErr('BAD_INPUT', 'event.topic'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: '2026-12-26T10:00:00Z', endUtc: '2026-12-26T10:00:00Z' }, 'evt-eq')),
    hasErr('BAD_INPUT', 'strictly after'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: '2026-02-30T10:00:00Z' }, 'evt-cal')),
    hasErr('BAD_INPUT', 'valid calendar UTC'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: 'not-iso' }, 'evt-iso')),
    hasErr('BAD_INPUT', 'YYYY-MM-DD'),
  );
  const badStart = makeBookedEvent({}, 'evt-num');
  Object.defineProperty(badStart.payload, 'startUtc', { value: 123, enumerable: true, configurable: true });
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, badStart),
    hasErr('BAD_INPUT', 'UTC ISO-8601'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: '2026-12-26T24:00:00Z' }, 'evt-hr')),
    hasErr('BAD_INPUT', 'valid calendar UTC'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: '2026-12-26T10:60:00Z' }, 'evt-min')),
    hasErr('BAD_INPUT', 'valid calendar UTC'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: '2026-12-26T10:00:60Z' }, 'evt-sec')),
    hasErr('BAD_INPUT', 'valid calendar UTC'),
  );
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ startUtc: '2026-13-01T10:00:00Z' }, 'evt-mon')),
    hasErr('BAD_INPUT', 'valid calendar UTC'),
  );
  const msEvt = await port.ingestAppointmentBooked(
    JOINER,
    makeBookedEvent({ appointmentId: 'apt-ms', startUtc: '2026-12-26T10:00:00.250Z', endUtc: '2026-12-26T11:00:00.250Z' }, 'evt-ms'),
  );
  assert.match(msEvt.metadata, /start:2026-12-26T10:00:00\.250Z/);
  await assert.rejects(
    () => port.ingestAppointmentBooked(JOINER, makeBookedEvent({ kind: 'webinar' as 'class' }, 'evt-kind')),
    hasErr('BAD_INPUT', 'consultation'),
  );
});

test('twin mode enforces room lifecycle, join grant bounds, maxParticipants, and no secret leak', async () => {
  const port = createLiveVideoTwin({
    now: makeClock(['2026-12-25T12:00:00Z', '2026-12-25T12:01:00Z', '2026-12-25T12:02:00Z']),
  });
  const hostGrant = await port.issueJoinGrant(JOINER, {
    roomId: 'room-consult-101',
    participantRef: 'host-synthetic-01@example.com',
    role: 'host',
  });
  assert.equal(hostGrant.roomId, 'room-consult-101');
  assert.equal(hostGrant.roomName, 'consult-apt-101');
  assert.equal(hostGrant.role, 'host');
  assert.equal(hostGrant.ttlSeconds, 900);
  assert.equal(hostGrant.issuedAt, '2026-12-25T12:00:00Z');
  assert.equal(hostGrant.expiresAt, '2026-12-25T12:15:00Z');
  assert.deepEqual(hostGrant.permissions, ['publish', 'subscribe', 'moderate']);
  assert.equal(hostGrant.serverUrl, 'wss://livekit-twin.example.com');
  assert.match(hostGrant.token, /^lvg_[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{32}$/);
  assert.equal(hostGrant.token.includes('twin-signing-placeholder'), false);
  assert.equal(findSecrets(hostGrant.token).length, 0);

  const active = await port.getRoom(JOINER, 'room-consult-101');
  assert.equal(active.status, 'active');
  assert.equal(active.startedAt, '2026-12-25T12:00:00Z');
  assert.equal(hostGrant.grantId, 'grant-room-consult-101-1');

  const guestGrant = await port.issueJoinGrant(JOINER, {
    roomId: 'room-consult-101',
    participantRef: 'guest-synthetic-01@example.com',
    role: 'participant',
    ttlSeconds: 60,
  });
  assert.equal(guestGrant.grantId, 'grant-room-consult-101-2');
  assert.equal(guestGrant.role, 'participant');
  assert.deepEqual(guestGrant.permissions, ['publish', 'subscribe']);
  assert.equal(guestGrant.expiresAt, '2026-12-25T12:02:00Z');
  assert.equal((await port.getRoom(JOINER, 'room-consult-101')).startedAt, '2026-12-25T12:00:00Z');

  const rejoin = await port.issueJoinGrant(JOINER, {
    roomId: 'room-consult-101',
    participantRef: 'host-synthetic-01@example.com',
    role: 'host',
    ttlSeconds: 3_600,
  });
  assert.equal(rejoin.expiresAt, '2026-12-25T13:02:00Z');
  assert.equal((await port.getRoom(JOINER, 'room-consult-101')).participantRefs.length, 2);

  await assert.rejects(
    () => port.issueJoinGrant(JOINER, { roomId: 'room-consult-101', participantRef: 'extra@example.com', role: 'participant' }),
    hasErr('CONFLICT', 'maxParticipants'),
  );
  await assert.rejects(
    () => port.issueJoinGrant(JOINER, { roomId: 'room-consult-101', participantRef: 'host-synthetic-01@example.com', role: 'host', ttlSeconds: 59 }),
    hasErr('BAD_INPUT', 'ttlSeconds'),
  );
  await assert.rejects(
    () => port.issueJoinGrant(JOINER, { roomId: 'room-consult-101', participantRef: 'host-synthetic-01@example.com', role: 'host', ttlSeconds: 3_601 }),
    hasErr('BAD_INPUT', 'ttlSeconds'),
  );
  await assert.rejects(
    () => port.issueJoinGrant(JOINER, {
      roomId: 'room-consult-101',
      participantRef: 'bad ref!',
      role: 'host',
    }),
    hasErr('BAD_INPUT', 'participantRef'),
  );
  await assert.rejects(
    () => port.issueJoinGrant(JOINER, {
      roomId: 'room-consult-101',
      participantRef: 'host-synthetic-01@example.com',
      role: 'observer' as 'participant',
    }),
    hasErr('BAD_INPUT', 'role'),
  );
  await assert.rejects(
    () => port.issueJoinGrant(JOINER, { roomId: 'room-consult-102', participantRef: 'late@example.com', role: 'participant' }),
    hasErr('CONFLICT', 'already ended'),
  );
});

test('twin mode gates recording on active room and explicit consent, validates path, and auto-stops on endRoom', async () => {
  const events: LiveVideoOutboxEvent[] = [];
  const port = createLiveVideoTwin({
    now: makeClock(['2026-12-25T09:00:00Z', '2026-12-25T09:05:00Z', '2026-12-25T09:15:00Z']),
    onOutboxEvent: (ev) => {
      events.push(ev);
    },
  });

  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-consult-101', outputPath: 'rec/a.mp4', consentGiven: true }),
    hasErr('CONFLICT', 'must be active'),
  );
  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'rec/a.mp4', consentGiven: false }),
    hasErr('BAD_INPUT', 'consentGiven'),
  );
  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: '../escape.mp4', consentGiven: true }),
    hasErr('BAD_INPUT', 'outputPath'),
  );
  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: '/abs/path.mp4', consentGiven: true }),
    hasErr('BAD_INPUT', 'outputPath'),
  );
  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'bad path!.mp4', consentGiven: true }),
    hasErr('BAD_INPUT', 'outputPath'),
  );
  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: `rec/${withFakeSecret('ghp')}.mp4`, consentGiven: true }),
    hasErr('BAD_INPUT', 'outputPath contains secret-shaped'),
  );
  await assert.rejects(() => port.stopRecording(FULL, 'room-class-201'), hasErr('CONFLICT', 'no active recording'));

  const recording = await port.startRecording(FULL, {
    roomId: 'room-class-201',
    outputPath: 'recordings/class-201.mp4',
    consentGiven: true,
  });
  assert.equal(recording.recording?.egressId, 'egress-1');
  assert.equal(recording.recording?.status, 'active');
  assert.equal(recording.recording?.outputPath, 'recordings/class-201.mp4');
  assert.equal(recording.recording?.startedAt, '2026-12-25T09:00:00Z');
  assert.equal(recording.recording?.stoppedAt, null);

  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'rec/dup.mp4', consentGiven: true }),
    hasErr('CONFLICT', 'already has an active recording'),
  );

  const stopped = await port.stopRecording(FULL, 'room-class-201');
  assert.equal(stopped.recording?.status, 'stopped');
  assert.equal(stopped.recording?.stoppedAt, '2026-12-25T09:05:00Z');
  await assert.rejects(() => port.stopRecording(FULL, 'room-class-201'), hasErr('CONFLICT', 'no active recording'));

  const endedScheduled = await port.endRoom(FULL, 'room-consult-101');
  assert.equal(endedScheduled.status, 'ended');
  assert.equal(endedScheduled.durationSeconds, 0);
  assert.equal(events[0]?.topic, 'video.room.ended');
  assert.equal(events[0]?.payload.durationSeconds, 0);
  assert.equal(events[0]?.payload.participantCount, 0);
  assert.equal(events[0]?.payload.recordingStopped, false);
  assert.equal(events[0]?.payload.egressId, null);

  const endedAgain = await port.endRoom(FULL, 'room-consult-101');
  assert.equal(endedAgain.id, 'room-consult-101');
  assert.equal(events.length, 1);
});

test('twin mode endRoom auto-stops active recording and emits deterministic video.room.ended event', async () => {
  const events: LiveVideoOutboxEvent[] = [];
  const port = createLiveVideoTwin({
    now: makeClock(['2026-12-25T08:40:00Z', '2026-12-25T09:00:00Z']),
    onOutboxEvent: (ev) => {
      events.push(ev);
    },
  });
  await port.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'recordings/c.mp4', consentGiven: true });
  const ended = await port.endRoom(FULL, 'room-class-201');
  assert.equal(ended.status, 'ended');
  assert.equal(ended.recording?.status, 'stopped');
  assert.equal(ended.recording?.stoppedAt, '2026-12-25T09:00:00Z');
  assert.equal(ended.durationSeconds, 1800);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'video.room.ended',
    idempotencyKey: 'video.room.ended:room-class-201',
    payload: {
      roomId: 'room-class-201',
      roomName: 'class-cohort-201',
      kind: 'class',
      appointmentId: 'apt-201',
      participantCount: 2,
      durationSeconds: 1800,
      startedAt: '2026-12-25T08:30:00Z',
      endedAt: '2026-12-25T09:00:00Z',
      recordingStopped: true,
      egressId: 'egress-1',
    },
  });
  await assert.rejects(
    () => port.startRecording(FULL, { roomId: 'room-class-201', outputPath: 'recordings/d.mp4', consentGiven: true }),
    hasErr('CONFLICT', 'must be active'),
  );
});

test('live mode validates liveBaseUrl, timeout, and apiTokenEnv configuration', (t) => {
  makeEnv(t, FAKE_API_TOKEN);
  assert.throws(() => createLiveVideoAdapter({ mode: 'live' }), hasErr('MISCONFIGURED', 'liveBaseUrl'));
  assert.throws(() => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'not-a-url', apiTokenEnv: TOKEN_ENV }), hasErr('MISCONFIGURED', 'valid URL'));
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'https://user:pass@livekit.example.com', apiTokenEnv: TOKEN_ENV }),
    hasErr('MISCONFIGURED', 'credentials'),
  );
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'http://livekit.example.com', apiTokenEnv: TOKEN_ENV }),
    hasErr('MISCONFIGURED', 'https:'),
  );
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'https://livekit.example.com', apiTokenEnv: TOKEN_ENV, requestTimeoutMs: 0 }),
    hasErr('MISCONFIGURED', 'requestTimeoutMs'),
  );
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'https://livekit.example.com' }),
    hasErr('MISCONFIGURED', 'apiTokenEnv'),
  );

  const localAdapter = createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:7880', apiTokenEnv: TOKEN_ENV });
  assert.ok(localAdapter);
  const localhostAdapter = createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'http://localhost:7880', apiTokenEnv: TOKEN_ENV });
  assert.ok(localhostAdapter);
  const ipv6Adapter = createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'http://[::1]:7880', apiTokenEnv: TOKEN_ENV });
  assert.ok(ipv6Adapter);
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'ftp://livekit.example.com', apiTokenEnv: TOKEN_ENV }),
    hasErr('MISCONFIGURED', 'https:'),
  );
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'https://livekit.example.com', apiTokenEnv: TOKEN_ENV, requestTimeoutMs: 1.5 }),
    hasErr('MISCONFIGURED', 'requestTimeoutMs'),
  );

  makeEnv(t, undefined);
  assert.throws(
    () => createLiveVideoAdapter({ mode: 'live', liveBaseUrl: 'https://livekit.example.com', apiTokenEnv: TOKEN_ENV }),
    hasErr('MISCONFIGURED', 'empty or unset'),
  );
});

test('live mode exercises all 5 LiveKit Twirp endpoints via injected fetchImpl without mutating globalThis.fetch', async (t) => {
  makeEnv(t, FAKE_API_TOKEN);
  const fetchDescriptorBefore = Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.value;
  const calls: Array<{ readonly url: string; readonly method: string; readonly auth: string | null; readonly body: unknown }> = [];
  const events: LiveVideoOutboxEvent[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hdrs = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: reqUrl, method: init?.method ?? '', auth: hdrs.get('authorization'), body });
    assert.ok(init?.signal instanceof AbortSignal);

    if (reqUrl.endsWith('/twirp/livekit.RoomService/CreateRoom')) {
      return jsonResponse({
        sid: 'RM-101',
        name: 'apt-apt-301',
        max_participants: 4,
        num_participants: 0,
        empty_timeout: 300,
        metadata: 'appointment:apt-301',
      });
    }
    if (reqUrl.endsWith('/twirp/livekit.RoomService/ListRooms')) {
      const reqNames = (body as { readonly names?: readonly string[] } | undefined)?.names;
      if (reqNames !== undefined && reqNames.includes('missing-room')) {
        return jsonResponse({ rooms: [] });
      }
      if (reqNames !== undefined && reqNames.includes('RM-303')) {
        return jsonResponse({
          rooms: [{
            sid: 'RM-303',
            name: 'remote-only',
            max_participants: 4,
            num_participants: 0,
            empty_timeout: 180,
            metadata: 'fetched',
          }],
        });
      }
      return jsonResponse({
        rooms: [
          {
            sid: 'RM-101',
            name: 'apt-apt-301',
            max_participants: 4,
            num_participants: 1,
            empty_timeout: 300,
            metadata: 'updated meta',
          },
          {
            sid: 'RM-202',
            name: 'external-room',
            max_participants: 6,
            num_participants: 2,
            empty_timeout: 120,
            metadata: 'remote',
          },
        ],
      });
    }
    if (reqUrl.endsWith('/twirp/livekit.Egress/StartRoomCompositeEgress')) {
      return jsonResponse({ egress_id: 'EG-55', room_name: 'apt-apt-301', status: 'EGRESS_ACTIVE' });
    }
    if (reqUrl.endsWith('/twirp/livekit.Egress/StopEgress')) {
      return jsonResponse({ egress_id: 'EG-55', room_name: 'apt-apt-301', status: 'EGRESS_COMPLETE' });
    }
    if (reqUrl.endsWith('/twirp/livekit.RoomService/DeleteRoom')) {
      return jsonResponse({});
    }
    return jsonResponse({ msg: 'unexpected endpoint' }, 404);
  };

  const port = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com/',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl,
    now: makeClock([
      '2026-12-25T14:00:00Z',
      '2026-12-25T14:01:00Z',
      '2026-12-25T14:02:00Z',
      '2026-12-25T14:05:00Z',
      '2026-12-25T14:10:00Z',
      '2026-12-25T14:15:00Z',
      '2026-12-25T14:20:00Z',
      '2026-12-25T14:25:00Z',
    ]),
    onOutboxEvent: (ev) => {
      events.push(ev);
    },
  });

  const room = await port.ingestAppointmentBooked(FULL, makeBookedEvent({ maxParticipants: 4 }));
  assert.equal(room.id, 'RM-101');
  assert.equal(room.name, 'apt-apt-301');
  assert.equal(room.kind, 'consultation');
  assert.equal(room.status, 'scheduled');
  assert.equal(room.hostRef, 'resource-room-a');
  assert.equal(room.maxParticipants, 4);
  assert.equal(room.emptyTimeoutSeconds, 300);
  assert.equal(room.createdAt, '2026-12-25T14:00:00Z');
  assert.equal(room.startedAt, null);
  assert.equal(room.metadata, 'appointment:apt-301;contact:contact-synthetic-01@example.com;start:2026-12-26T09:00:00Z');

  const replay = await port.ingestAppointmentBooked(FULL, makeBookedEvent());
  assert.equal(replay.id, 'RM-101');
  await assert.rejects(() => port.createRoom(FULL, { name: 'apt-apt-301', hostRef: 'h@example.com' }), hasErr('CONFLICT', 'already exists'));
  await assert.rejects(
    () => port.ingestAppointmentBooked(FULL, makeBookedEvent({ appointmentId: 'apt-999' }, 'evt-apt-301')),
    hasErr('CONFLICT', 'already bound'),
  );

  const listed = await port.listRooms(FULL);
  assert.equal(listed.length, 2);
  assert.equal(listed[0]?.id, 'RM-101');
  assert.equal(listed[0]?.appointmentId, 'apt-301');
  assert.equal(listed[1]?.id, 'RM-202');
  assert.equal(listed[1]?.status, 'active');

  assert.equal((await port.getRoom(FULL, 'RM-101')).id, 'RM-101');
  await assert.rejects(() => port.getRoom(FULL, 'missing-room'), hasErr('NOT_FOUND', 'missing-room'));
  const fetchedRemote = await port.getRoom(FULL, 'RM-303');
  assert.equal(fetchedRemote.name, 'remote-only');
  assert.equal(fetchedRemote.status, 'scheduled');
  assert.equal(fetchedRemote.appointmentId, null);
  assert.equal(fetchedRemote.hostRef, 'livekit-upstream');
  assert.equal(fetchedRemote.emptyTimeoutSeconds, 180);
  assert.equal(fetchedRemote.durationSeconds, null);
  assert.equal(fetchedRemote.metadata, 'fetched');
  assert.equal((await port.getRoom(FULL, 'RM-303')).id, 'RM-303');

  const grant = await port.issueJoinGrant(FULL, { roomId: 'RM-101', participantRef: 'user@example.com', role: 'host' });
  assert.equal(grant.grantId, 'grant-RM-101-1');
  assert.equal(grant.issuedAt, '2026-12-25T14:05:00Z');
  assert.equal(grant.expiresAt, '2026-12-25T14:20:00Z');
  assert.equal(grant.serverUrl, 'wss://livekit.example.com');
  assert.equal(grant.token.includes(FAKE_API_TOKEN), false);

  const rec = await port.startRecording(FULL, { roomId: 'RM-101', outputPath: 'rec/rm-101.mp4', consentGiven: true });
  assert.equal(rec.recording?.egressId, 'EG-55');
  assert.equal(rec.recording?.status, 'active');
  assert.equal(rec.recording?.consentGiven, true);

  const stopped = await port.stopRecording(FULL, 'RM-101');
  assert.equal(stopped.recording?.status, 'stopped');

  await port.startRecording(FULL, { roomId: 'RM-101', outputPath: 'rec/rm-101-b.mp4', consentGiven: true });
  const ended = await port.endRoom(FULL, 'RM-101');
  assert.equal(ended.status, 'ended');
  assert.equal(ended.recording?.status, 'stopped');
  assert.equal(ended.durationSeconds, 1200);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.payload.recordingStopped, true);

  assert.equal((await port.endRoom(FULL, 'RM-101')).status, 'ended');
  assert.equal(events.length, 1);
  assert.equal(calls.every((c) => c.method === 'POST' && c.auth === `Bearer ${FAKE_API_TOKEN}`), true);
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    [
      '/twirp/livekit.RoomService/CreateRoom',
      '/twirp/livekit.RoomService/ListRooms',
      '/twirp/livekit.RoomService/ListRooms',
      '/twirp/livekit.RoomService/ListRooms',
      '/twirp/livekit.Egress/StartRoomCompositeEgress',
      '/twirp/livekit.Egress/StopEgress',
      '/twirp/livekit.Egress/StartRoomCompositeEgress',
      '/twirp/livekit.Egress/StopEgress',
      '/twirp/livekit.RoomService/DeleteRoom',
    ],
  );
  assert.equal(calls[0]?.body !== undefined && typeof calls[0].body === 'object', true);
  assert.deepEqual(calls[0]?.body, {
    name: 'apt-apt-301',
    empty_timeout: 300,
    max_participants: 4,
    metadata: 'appointment:apt-301;contact:contact-synthetic-01@example.com;start:2026-12-26T09:00:00Z',
  });
  assert.deepEqual(calls[4]?.body, { room_name: 'apt-apt-301', file_outputs: [{ filepath: 'rec/rm-101.mp4' }] });
  assert.deepEqual(calls[5]?.body, { egress_id: 'EG-55' });
  assert.deepEqual(calls[7]?.body, { egress_id: 'EG-55' });
  assert.deepEqual(calls[8]?.body, { room: 'apt-apt-301' });
  assert.equal(Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.value, fetchDescriptorBefore);
});

test('live mode maps HTTP errors and redacts secrets from upstream error messages', async (t) => {
  makeEnv(t, FAKE_API_TOKEN);
  const leaked = withFakeSecret('ghp');
  const makePort = (status: number, body: unknown, isText = false): LiveVideoPort =>
    createLiveVideoAdapter({
      mode: 'live',
      liveBaseUrl: 'https://livekit.example.com',
      apiTokenEnv: TOKEN_ENV,
      fetchImpl: async () => (isText ? new Response('raw error', { status }) : jsonResponse(body, status)),
    });

  await assert.rejects(() => makePort(401, { msg: `denied ${leaked}` }).listRooms(FULL), (err: unknown) => {
    assert.ok(hasErr('DENIED', 'denied')(err));
    assert.equal(err instanceof Error && err.message.includes(leaked), false);
    return true;
  });
  await assert.rejects(() => makePort(403, { msg: 'forbidden' }).listRooms(FULL), hasErr('DENIED', 'forbidden'));
  await assert.rejects(() => makePort(404, { msg: 'missing' }).listRooms(FULL), hasErr('NOT_FOUND', 'missing'));
  await assert.rejects(() => makePort(409, { msg: 'exists' }).listRooms(FULL), hasErr('CONFLICT', 'exists'));
  await assert.rejects(() => makePort(400, { msg: 'bad' }).listRooms(FULL), hasErr('BAD_INPUT', 'bad'));
  await assert.rejects(() => makePort(422, { msg: 'unprocessable' }).listRooms(FULL), hasErr('BAD_INPUT', 'unprocessable'));
  await assert.rejects(() => makePort(500, 'raw', true).listRooms(FULL), hasErr('UPSTREAM', 'HTTP 500'));
  await assert.rejects(() => makePort(500, { msg: 'x'.repeat(260) }).listRooms(FULL), (err: unknown) => {
    assert.ok(hasErr('UPSTREAM', 'HTTP 500')(err));
    assert.equal(err instanceof Error && err.message.includes('x'.repeat(201)), false);
    return true;
  });
  await assert.rejects(
    () => makePort(500, { msg: 'boom' }).createRoom(FULL, { name: 'r-fail', hostRef: 'h@example.com' }),
    hasErr('UPSTREAM', 'failed creating LiveKit room'),
  );
  await assert.rejects(() => makePort(500, { msg: 'boom' }).getRoom(FULL, 'r-fail'), hasErr('UPSTREAM', 'failed fetching LiveKit room'));
  await assert.rejects(() => makePort(200, { rooms: [{ name: 'r-1' }] }).listRooms(FULL), hasErr('BAD_INPUT', 'room.sid'));
  await assert.rejects(() => makePort(200, { rooms: [{ sid: 'RM-1' }] }).listRooms(FULL), hasErr('BAD_INPUT', 'room.name'));
  await assert.rejects(
    () => makePort(200, { rooms: [{ sid: 'RM-1', name: 'r-1', max_participants: 1 }] }).listRooms(FULL),
    hasErr('BAD_INPUT', 'room.max_participants'),
  );
  await assert.rejects(
    () => makePort(200, { rooms: [{ sid: 'RM-1', name: 'r-1', empty_timeout: 5 }] }).listRooms(FULL),
    hasErr('BAD_INPUT', 'room.empty_timeout'),
  );
  await assert.rejects(() => makePort(200, { rooms: 'nope' }).listRooms(FULL), hasErr('UPSTREAM', 'rooms array'));
  await assert.rejects(() => makePort(200, { rooms: ['bad'] }).listRooms(FULL), hasErr('UPSTREAM', 'must be an object'));
  await assert.rejects(() => makePort(200, { rooms: 'nope' }).getRoom(FULL, 'missing'), hasErr('UPSTREAM', 'rooms array'));
  await assert.rejects(() => makePort(200, 'nope').createRoom(FULL, { name: 'r-1', hostRef: 'h@example.com' }), hasErr('UPSTREAM', 'must be an object'));

  const liveClockErr = (times: readonly string[]): LiveVideoPort =>
    createLiveVideoAdapter({
      mode: 'live',
      liveBaseUrl: 'https://livekit.example.com',
      apiTokenEnv: TOKEN_ENV,
      now: makeClock(times),
      fetchImpl: async (input) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-C', name: 'r-c' });
        if (reqUrl.endsWith('StartRoomCompositeEgress')) return jsonResponse({ egress_id: 'EG-C' });
        if (reqUrl.endsWith('ListRooms')) return jsonResponse({ rooms: [{ sid: 'RM-C', name: 'r-c' }] });
        return jsonResponse({});
      },
    });
  await assert.rejects(() => liveClockErr(['bad']).createRoom(FULL, { name: 'r-c', hostRef: 'h@example.com' }), hasErr('BAD_INPUT', 'clock'));
  await assert.rejects(() => liveClockErr(['bad']).listRooms(FULL), hasErr('BAD_INPUT', 'clock'));
  await assert.rejects(() => liveClockErr(['bad']).getRoom(FULL, 'RM-C'), hasErr('BAD_INPUT', 'clock'));
  const liveJoinClk = liveClockErr(['2026-12-25T10:00:00Z', 'bad']);
  await liveJoinClk.createRoom(FULL, { name: 'r-c', hostRef: 'h@example.com' });
  await assert.rejects(
    () => liveJoinClk.issueJoinGrant(FULL, { roomId: 'RM-C', participantRef: 'h@example.com', role: 'host' }),
    hasErr('BAD_INPUT', 'clock'),
  );
  const liveRecClk = liveClockErr(['2026-12-25T10:00:00Z', '2026-12-25T10:01:00Z', 'bad']);
  await liveRecClk.createRoom(FULL, { name: 'r-c', hostRef: 'h@example.com' });
  await liveRecClk.issueJoinGrant(FULL, { roomId: 'RM-C', participantRef: 'h@example.com', role: 'host' });
  await assert.rejects(
    () => liveRecClk.startRecording(FULL, { roomId: 'RM-C', outputPath: 'rec/c.mp4', consentGiven: true }),
    hasErr('BAD_INPUT', 'clock'),
  );
  const liveEndClk = liveClockErr(['2026-12-25T10:00:00Z', 'bad']);
  await liveEndClk.createRoom(FULL, { name: 'r-c', hostRef: 'h@example.com' });
  await assert.rejects(() => liveEndClk.endRoom(FULL, 'RM-C'), hasErr('BAD_INPUT', 'clock'));

  const badEgressPort = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl: async (input) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-9', name: 'r-9' });
      return jsonResponse('not-an-object');
    },
  });
  await badEgressPort.createRoom(FULL, { name: 'r-9', hostRef: 'h@example.com' });
  await badEgressPort.issueJoinGrant(FULL, { roomId: 'RM-9', participantRef: 'h@example.com', role: 'host' });
  await assert.rejects(
    () => badEgressPort.startRecording(FULL, { roomId: 'RM-9', outputPath: 'rec/r9.mp4', consentGiven: true }),
    hasErr('UPSTREAM', 'egress response must be an object'),
  );
  await assert.rejects(() => badEgressPort.getRoom(FULL, 'bad'), hasErr('UPSTREAM', 'rooms array'));
  await assert.rejects(() => badEgressPort.getRoom(FULL, 'bad room!'), hasErr('BAD_INPUT', 'roomId'));
  await assert.rejects(() => badEgressPort.endRoom(FULL, 'bad room!'), hasErr('BAD_INPUT', 'roomId'));
  await assert.rejects(
    () => badEgressPort.issueJoinGrant(FULL, { roomId: 'nope', participantRef: 'h@example.com', role: 'host' }),
    hasErr('NOT_FOUND', 'nope'),
  );
  await assert.rejects(
    () => makePort(200, { rooms: [{ sid: 'RM-1', name: 'r-1' }] }).getRoom(FULL, 'nope'),
    hasErr('NOT_FOUND', 'nope'),
  );

  const errEgressPort = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl: async (input) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-E', name: 'r-e' });
      if (reqUrl.endsWith('StartRoomCompositeEgress')) return jsonResponse({ msg: 'fail' }, 500);
      return jsonResponse({});
    },
  });
  await errEgressPort.createRoom(FULL, { name: 'r-e', hostRef: 'h@example.com' });
  await errEgressPort.issueJoinGrant(FULL, { roomId: 'RM-E', participantRef: 'h@example.com', role: 'host' });
  await assert.rejects(
    () => errEgressPort.startRecording(FULL, { roomId: 'RM-E', outputPath: 'rec/e.mp4', consentGiven: true }),
    hasErr('UPSTREAM', 'failed starting LiveKit recording egress'),
  );

  const badIdEgress = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl: async (input) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-I', name: 'r-i' });
      if (reqUrl.endsWith('StartRoomCompositeEgress')) return jsonResponse({ egress_id: 'bad id!' });
      return jsonResponse({});
    },
  });
  await badIdEgress.createRoom(FULL, { name: 'r-i', hostRef: 'h@example.com' });
  await badIdEgress.issueJoinGrant(FULL, { roomId: 'RM-I', participantRef: 'h@example.com', role: 'host' });
  await assert.rejects(
    () => badIdEgress.startRecording(FULL, { roomId: 'RM-I', outputPath: 'rec/i.mp4', consentGiven: true }),
    hasErr('BAD_INPUT', 'egress.egress_id'),
  );

  const stopErrPort = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl: async (input) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-S', name: 'r-s' });
      if (reqUrl.endsWith('StartRoomCompositeEgress')) return jsonResponse({ egress_id: 'EG-S' });
      if (reqUrl.endsWith('StopEgress')) return jsonResponse({ msg: 'fail' }, 500);
      if (reqUrl.endsWith('DeleteRoom')) return jsonResponse({ msg: 'fail' }, 500);
      return jsonResponse({});
    },
  });
  await stopErrPort.createRoom(FULL, { name: 'r-s', hostRef: 'h@example.com' });
  await stopErrPort.issueJoinGrant(FULL, { roomId: 'RM-S', participantRef: 'h@example.com', role: 'host' });
  await stopErrPort.startRecording(FULL, { roomId: 'RM-S', outputPath: 'rec/s.mp4', consentGiven: true });
  await assert.rejects(() => stopErrPort.stopRecording(FULL, 'RM-S'), hasErr('UPSTREAM', 'failed stopping LiveKit recording egress'));
  await assert.rejects(() => stopErrPort.endRoom(FULL, 'RM-S'), hasErr('UPSTREAM', 'failed stopping active LiveKit recording egress'));

  const delErrPort = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl: async (input) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-D', name: 'r-d' });
      if (reqUrl.endsWith('DeleteRoom')) return jsonResponse({ msg: 'fail' }, 500);
      return jsonResponse({});
    },
  });
  await delErrPort.createRoom(FULL, { name: 'r-d', hostRef: 'h@example.com' });
  await assert.rejects(() => delErrPort.endRoom(FULL, 'RM-D'), hasErr('UPSTREAM', 'failed deleting LiveKit room'));

  const renamedPort = createLiveVideoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://livekit.example.com',
    apiTokenEnv: TOKEN_ENV,
    fetchImpl: async (input) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith('CreateRoom')) return jsonResponse({ sid: 'RM-OLD', name: 'shared-name' });
      return jsonResponse({ rooms: [{ sid: 'RM-NEW', name: 'shared-name', max_participants: 4 }] });
    },
  });
  await renamedPort.createRoom(FULL, { name: 'shared-name', hostRef: 'h@example.com' });
  const merged = await renamedPort.listRooms(FULL);
  assert.equal(merged.some((r) => r.id === 'RM-NEW' && r.hostRef === 'h@example.com'), true);
});
