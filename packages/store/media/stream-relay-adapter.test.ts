// Comprehensive tests for `stream-relay` (MediaMTX-shaped) adapter: twin mode, live injected fetchImpl, RBAC, secrets, and fixture validation.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_STREAM_RELAY_FIXTURE_PATH,
  StreamRelayAdapterError,
  createStreamRelayAdapter,
  createStreamRelayTwin,
  loadStreamRelayTwinFixture,
  validateStreamPathName,
  type StreamPath,
  type StreamRelayOutboxEvent,
} from './stream-relay-adapter.ts';

const READER = { seatId: 'seat-reader', capabilities: ['streams.read'] };
const PUBLISHER = { seatId: 'seat-pub', capabilities: ['streams.read', 'streams.publish'] };
const NONE = { seatId: 'seat-none', capabilities: [] };

const isCode = (expected: string, contains?: string) => (err: unknown): boolean =>
  err instanceof StreamRelayAdapterError
  && err.name === 'StreamRelayAdapterError'
  && err.code === expected
  && (contains === undefined || err.message.includes(contains));

const synthSecret = (prefix: string): string => [prefix, 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const synthRtmpKey = (): string => ['livekey', 'syn', '0123456789abcdef'].join('-');
const synthPassphrase = (): string => ['srtpass', 'syn', '9876543210fedcba'].join('-');

function withTempFixture(content: string, run: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'stream-relay-fix-'));
  try {
    const file = join(dir, 'fixture.json');
    writeFileSync(file, content, 'utf8');
    run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('fixture loader validates default synthetic fixture and rejects invalid or secret-bearing fixtures', () => {
  const fx = loadStreamRelayTwinFixture(DEFAULT_STREAM_RELAY_FIXTURE_PATH);
  assert.equal(fx.schema, 'siso.twin-fixture/1');
  assert.equal(fx.block, 'stream-relay');
  assert.equal(fx.syntheticOnly, true);
  assert.equal(fx.upstream, 'bluenviron/mediamtx');
  assert.deepEqual(fx.paths.map((p) => p.name), ['stage-main', 'studio-webrtc', 'loopback-active']);
  assert.equal(fx.paths[0]?.restreamTargets[0]?.endpoint, 'rtmps://relay.example.com:443/live');
  assert.equal(fx.paths[2]?.publisher?.publisherId, 'pub-seed-01');

  const baseObj = {
    schema: 'siso.twin-fixture/1',
    block: 'stream-relay',
    version: '0.1.0',
    syntheticOnly: true,
    upstream: 'bluenviron/mediamtx',
    paths: [fx.paths[0]],
  };

  withTempFixture('[]', (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, schema: 'wrong/1' }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, block: 'other' }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, syntheticOnly: false }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: 'bad' }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [fx.paths[0], fx.paths[0]] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, version: ' ' }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'fixture.version'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, upstream: '' }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'fixture.upstream'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [null] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0]'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], sourceProtocol: 'ftp' }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].sourceProtocol'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], ready: 'yes' }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0].ready'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], maxReaders: 0 }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].maxReaders'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], restreamTargets: {} }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0].restreamTargets'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], tracks: 'H264' }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0].tracks'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], publisher: 42 }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0].publisher'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], publisher: {
    publisherId: 'bad id', protocol: 'rtmp', startedAt: '2026-12-25T08:00:00Z', idempotencyKey: 'k1',
  } }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].publisher.publisherId'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], publisher: {
    publisherId: 'pub-1', protocol: 'rtmp', startedAt: 'not-iso', idempotencyKey: 'k1',
  } }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].publisher.startedAt'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], publisher: {
    publisherId: 'pub-1', protocol: 'rtmp', startedAt: '2026-12-25T08:00:00Z', idempotencyKey: 'bad key',
  } }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].publisher.idempotencyKey'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], restreamTargets: ['bad'] }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0].restreamTargets[0]'));
  });
  const badProtoTarget = { id: 'r1', protocol: 'ftp', endpoint: 'rtmp://relay.example.com/live', hasCredentials: false };
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], restreamTargets: [badProtoTarget] }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].restreamTargets[0].protocol'));
  });
  const badIdTarget = { id: 'bad id', protocol: 'rtmp', endpoint: 'rtmp://relay.example.com/live', hasCredentials: false };
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], restreamTargets: [badIdTarget] }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].restreamTargets[0].id'));
  });
  const badTarget = { id: 'r1', protocol: 'rtmp', endpoint: 'rtmp://relay.example.com/live', hasCredentials: 'yes' };
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], restreamTargets: [badTarget] }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('UPSTREAM', 'paths[0].restreamTargets[0].hasCredentials'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, paths: [{ ...fx.paths[0], tracks: [' '] }] }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('BAD_INPUT', 'paths[0].tracks[0]'));
  });
  withTempFixture(JSON.stringify({ ...baseObj, note: synthSecret('ghp') }), (f) => {
    assert.throws(() => loadStreamRelayTwinFixture(f), isCode('SECRET_LEAK'));
  });
});

test('validateStreamPathName rejects traversal, slashes, whitespace, control chars, and overlong names', () => {
  assert.equal(validateStreamPathName('stage-main_1.0'), 'stage-main_1.0');
  assert.equal(validateStreamPathName('a'.repeat(64)), 'a'.repeat(64));
  for (const bad of ['', '../secret', 'a/../b', 'a/b', 'a\\b', 'has space', 'ctrl\nchar', '.dot', '-dash', 'a..b', 'a'.repeat(65), 123]) {
    assert.throws(() => validateStreamPathName(bad), isCode('BAD_INPUT'));
  }
});

test('twin mode enforces RBAC, CRUD lifecycle, single-publisher conflict, idempotency, outbox events, and secret hygiene', async () => {
  const events: StreamRelayOutboxEvent[] = [];
  let clock = '2026-12-25T10:00:00Z';
  const twin = createStreamRelayAdapter({
    mode: 'twin',
    now: () => clock,
    onOutboxEvent: (ev) => events.push(ev),
  });

  await assert.rejects(() => twin.listPaths(NONE), isCode('DENIED'));
  await assert.rejects(() => twin.getPath(NONE, 'stage-main'), isCode('DENIED'));
  await assert.rejects(() => twin.createPath(READER, { name: 'new-room' }), isCode('DENIED'));
  await assert.rejects(() => twin.deletePath(READER, 'stage-main'), isCode('DENIED'));
  await assert.rejects(() => twin.startPublish(READER, {
    path: 'stage-main', publisherId: 'pub-1', protocol: 'rtmp', idempotencyKey: 'k-deny-1',
  }), isCode('DENIED'));
  await assert.rejects(() => twin.stopPublish(READER, {
    path: 'stage-main', publisherId: 'pub-1', idempotencyKey: 'k-deny-2',
  }), isCode('DENIED'));
  await assert.rejects(() => twin.addRestreamTarget(READER, {
    path: 'stage-main', id: 't-deny', protocol: 'rtmp', endpoint: 'rtmps://relay.example.com/live',
  }), isCode('DENIED'));
  await assert.rejects(() => twin.removeRestreamTarget(READER, {
    path: 'stage-main', targetId: 'relay-example-rtmp',
  }), isCode('DENIED'));

  const initial = await twin.listPaths(READER);
  assert.deepEqual(initial.map((p) => p.name), ['loopback-active', 'stage-main', 'studio-webrtc']);
  const defaultTwin = createStreamRelayTwin();
  assert.equal((await defaultTwin.listPaths(READER)).length, 3);
  const defaultStarted = await defaultTwin.startPublish(PUBLISHER, {
    path: 'stage-main', publisherId: 'pub-def', protocol: 'rtmp', idempotencyKey: 'def-start-001',
  });
  assert.equal(defaultStarted.publisher?.startedAt, '2026-12-25T09:00:00Z');
  const fetched = await twin.getPath(READER, 'stage-main');
  assert.equal(fetched.ready, false);
  await assert.rejects(() => twin.getPath(READER, 'missing-path'), isCode('NOT_FOUND'));

  const created = await twin.createPath(PUBLISHER, { name: 'backup-ingest' });
  assert.equal(created.sourceProtocol, 'rtmp');
  assert.equal(created.ready, false);
  assert.equal(created.maxReaders, 100);
  await assert.rejects(() => twin.createPath(PUBLISHER, { name: 'backup-ingest' }), isCode('CONFLICT'));
  await assert.rejects(() => twin.createPath(PUBLISHER, { name: 'bad-proto', sourceProtocol: 'ftp' as 'rtmp' }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.createPath(PUBLISHER, { name: 'bad-readers', maxReaders: 0 }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.createPath(PUBLISHER, { name: 'bad-readers-float', maxReaders: 1.5 }), isCode('BAD_INPUT'));

  const key = synthRtmpKey();
  const pass = synthPassphrase();
  const started = await twin.startPublish(PUBLISHER, {
    path: 'backup-ingest',
    publisherId: 'pub-a',
    protocol: 'rtmp',
    idempotencyKey: 'pub-start-001',
    streamKey: key,
    srtPassphrase: pass,
  });
  assert.equal(started.ready, true);
  assert.deepEqual(started.tracks, ['H264']);
  assert.equal(started.publisher?.startedAt, '2026-12-25T10:00:00Z');
  assert.equal(started.publisher?.idempotencyKey, 'pub-start-001');
  assert.equal(JSON.stringify(started).includes(key), false);
  assert.equal(JSON.stringify(started).includes(pass), false);

  const replay = await twin.startPublish(PUBLISHER, {
    path: 'backup-ingest',
    publisherId: 'pub-a',
    protocol: 'rtmp',
    idempotencyKey: 'pub-start-001',
    streamKey: key,
    srtPassphrase: pass,
  });
  assert.deepEqual(replay, started);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.topic, 'stream.publish.started');
  assert.equal(events[0]?.idempotencyKey, 'pub-start-001');
  assert.equal(events[0]?.payload['hasCredentials'], true);
  assert.equal(JSON.stringify(events[0]).includes(key), false);
  assert.equal(JSON.stringify(events[0]).includes(pass), false);

  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'backup-ingest',
    publisherId: 'pub-a',
    protocol: 'srt',
    idempotencyKey: 'pub-start-001',
    streamKey: key,
    srtPassphrase: pass,
  }), isCode('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'backup-ingest',
    publisherId: 'pub-a',
    protocol: 'rtmp',
    idempotencyKey: 'pub-start-001',
    streamKey: key,
    srtPassphrase: 'different-passphrase',
  }), isCode('IDEMPOTENCY_CONFLICT'));

  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'backup-ingest',
    publisherId: 'pub-b',
    protocol: 'webrtc',
    idempotencyKey: 'pub-start-002',
  }), isCode('CONFLICT'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'loopback-active',
    publisherId: 'pub-c',
    protocol: 'srt',
    idempotencyKey: 'pub-start-003',
  }), isCode('CONFLICT'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'missing-path',
    publisherId: 'pub-c',
    protocol: 'srt',
    idempotencyKey: 'pub-start-004',
  }), isCode('NOT_FOUND'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'bad id',
    protocol: 'rtmp',
    idempotencyKey: 'pub-start-005',
  }), isCode('BAD_INPUT', 'publisherId'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-c',
    protocol: 'ftp' as 'rtmp',
    idempotencyKey: 'pub-start-005p',
  }), isCode('BAD_INPUT', 'protocol'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-c',
    protocol: 'rtmp',
    idempotencyKey: 'bad key',
  }), isCode('BAD_INPUT', 'idempotencyKey'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-c',
    protocol: 'rtmp',
    idempotencyKey: 'pub-start-006',
    streamKey: 'bad key',
  }), isCode('BAD_INPUT', 'streamKey'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-c',
    protocol: 'srt',
    idempotencyKey: 'pub-start-007',
    srtPassphrase: '',
  }), isCode('BAD_INPUT', 'srtPassphrase'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-c',
    protocol: 'srt',
    idempotencyKey: 'pub-start-008',
    srtPassphrase: 'bad\x00pass',
  }), isCode('BAD_INPUT', 'srtPassphrase'));
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-c',
    protocol: 'srt',
    idempotencyKey: 'pub-start-009',
    srtPassphrase: 'bad\x7fpass',
  }), isCode('BAD_INPUT', 'srtPassphrase'));

  await assert.rejects(() => twin.deletePath(PUBLISHER, 'backup-ingest'), isCode('CONFLICT'));
  await assert.rejects(() => twin.stopPublish(PUBLISHER, {
    path: 'backup-ingest', publisherId: 'bad id', idempotencyKey: 'pub-stop-bad-id',
  }), isCode('BAD_INPUT', 'publisherId'));
  await assert.rejects(() => twin.stopPublish(PUBLISHER, {
    path: 'backup-ingest', publisherId: 'pub-a', idempotencyKey: 'bad key',
  }), isCode('BAD_INPUT', 'idempotencyKey'));
  await assert.rejects(() => twin.stopPublish(PUBLISHER, {
    path: 'backup-ingest', publisherId: 'pub-other', idempotencyKey: 'pub-stop-wrong',
  }), isCode('CONFLICT'));
  await assert.rejects(() => twin.stopPublish(PUBLISHER, {
    path: 'stage-main', publisherId: 'pub-a', idempotencyKey: 'pub-stop-idle',
  }), isCode('CONFLICT'));

  const stopped = await twin.stopPublish(PUBLISHER, {
    path: 'backup-ingest', publisherId: 'pub-a', idempotencyKey: 'pub-stop-001',
  });
  assert.equal(stopped.ready, false);
  assert.equal(stopped.publisher, null);
  const stoppedReplay = await twin.stopPublish(PUBLISHER, {
    path: 'backup-ingest', publisherId: 'pub-a', idempotencyKey: 'pub-stop-001',
  });
  assert.deepEqual(stoppedReplay, stopped);
  assert.equal(events.length, 2);
  assert.equal(events[1]?.topic, 'stream.publish.stopped');
  assert.deepEqual(events[1]?.payload, { path: 'backup-ingest', publisherId: 'pub-a', protocol: 'rtmp' });

  await assert.rejects(() => twin.stopPublish(PUBLISHER, {
    path: 'backup-ingest', publisherId: 'pub-b', idempotencyKey: 'pub-stop-001',
  }), isCode('IDEMPOTENCY_CONFLICT'));

  const withPubNoTracks = await twin.startPublish(PUBLISHER, {
    path: 'studio-webrtc', publisherId: 'pub-w', protocol: 'webrtc', idempotencyKey: 'pub-start-webrtc-1',
  });
  assert.deepEqual(withPubNoTracks.tracks, ['VP8', 'OPUS']);
  assert.equal(events[2]?.payload['hasCredentials'], false);

  clock = 'not-a-timestamp';
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main', publisherId: 'pub-bad-clock', protocol: 'srt', idempotencyKey: 'pub-start-bad-clock',
  }), isCode('BAD_INPUT', 'clock'));
  clock = '2026-13-45T00:00:00Z';
  await assert.rejects(() => twin.startPublish(PUBLISHER, {
    path: 'stage-main', publisherId: 'pub-bad-date', protocol: 'srt', idempotencyKey: 'pub-start-bad-date',
  }), isCode('BAD_INPUT', 'clock'));

  const added = await twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'rtmp-out-1',
    protocol: 'rtmp',
    endpoint: 'rtmp://out.example.org/app',
    streamKey: key,
  });
  assert.equal(added.restreamTargets.length, 1);
  assert.equal(added.restreamTargets[0]?.protocol, 'rtmp');
  assert.equal(added.restreamTargets[0]?.endpoint, 'rtmp://out.example.org/app');
  assert.equal(added.restreamTargets[0]?.hasCredentials, true);
  assert.equal(JSON.stringify(added).includes(key), false);

  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest', id: 'bad id', protocol: 'rtmp', endpoint: 'rtmp://out.example.org/app',
  }), isCode('BAD_INPUT', 'target.id'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest', id: 'bad-p', protocol: 'ftp' as 'rtmp', endpoint: 'rtmp://out.example.org/app',
  }), isCode('BAD_INPUT', 'target.protocol'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest', id: 'bad-sk', protocol: 'rtmp', endpoint: 'rtmp://out.example.org/app', streamKey: 'bad key',
  }), isCode('BAD_INPUT', 'streamKey'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest', id: 'bad-sp', protocol: 'srt', endpoint: 'srt://out.example.org:8890', srtPassphrase: 'bad pass',
  }), isCode('BAD_INPUT', 'srtPassphrase'));

  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'rtmp-out-1',
    protocol: 'rtmp',
    endpoint: 'rtmp://out.example.org/app',
  }), isCode('CONFLICT'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'bad-url',
    protocol: 'rtmp',
    endpoint: 'not-a-url',
  }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'bad-space',
    protocol: 'rtmp',
    endpoint: 'rtmp://out.example.org/has space',
  }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'bad-cred',
    protocol: 'rtmp',
    endpoint: 'rtmps://user:pass@out.example.org/app',
  }), isCode('SECRET_LEAK'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'bad-query',
    protocol: 'srt',
    endpoint: 'srt://out.example.org:8890?passphrase=demo',
  }), isCode('SECRET_LEAK'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'bad-shape',
    protocol: 'webrtc',
    endpoint: `https://out.example.org/${synthSecret('ghp')}`,
  }), isCode('SECRET_LEAK'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'wrong-proto-rtmp',
    protocol: 'rtmp',
    endpoint: 'https://out.example.org/live',
  }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'wrong-proto-srt',
    protocol: 'srt',
    endpoint: 'rtmp://out.example.org/live',
  }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'wrong-proto-webrtc',
    protocol: 'webrtc',
    endpoint: 'http://remote.example.org/whip',
  }), isCode('BAD_INPUT'));

  const webrtcLocal = await twin.addRestreamTarget(PUBLISHER, {
    path: 'backup-ingest',
    id: 'webrtc-local',
    protocol: 'webrtc',
    endpoint: 'http://localhost:8889/whip/backup',
  });
  assert.equal(webrtcLocal.restreamTargets.length, 2);
  assert.equal(webrtcLocal.restreamTargets[1]?.hasCredentials, false);

  const removed = await twin.removeRestreamTarget(PUBLISHER, { path: 'backup-ingest', targetId: 'rtmp-out-1' });
  assert.deepEqual(removed.restreamTargets.map((t) => t.id), ['webrtc-local']);
  await assert.rejects(() => twin.removeRestreamTarget(PUBLISHER, {
    path: 'backup-ingest', targetId: 'bad id',
  }), isCode('BAD_INPUT', 'targetId'));
  await assert.rejects(() => twin.removeRestreamTarget(PUBLISHER, {
    path: 'backup-ingest', targetId: 'does-not-exist',
  }), isCode('NOT_FOUND'));

  await twin.deletePath(PUBLISHER, 'backup-ingest');
  await assert.rejects(() => twin.getPath(READER, 'backup-ingest'), isCode('NOT_FOUND'));
  await assert.rejects(() => twin.deletePath(PUBLISHER, 'backup-ingest'), isCode('NOT_FOUND'));
});

test('live mode validates base URL, timeout, auth header, endpoints, idempotency, conflict, and error redaction', async () => {
  assert.throws(() => createStreamRelayAdapter({ mode: 'live' }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: ' ' }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'not-url' }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'http://relay.example.com:9997' }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'https://user:pw@relay.example.com:9997' }), isCode('SECRET_LEAK'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'https://relay.example.com/api?x=1' }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'https://relay.example.com/api#frag' }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'https://relay.example.com', requestTimeoutMs: 0 }), isCode('MISCONFIGURED'));
  assert.throws(() => createStreamRelayAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:9997', requestTimeoutMs: 2.5 }), isCode('MISCONFIGURED'));

  const envName = 'STREAM_RELAY_TEST_TOKEN';
  const apiToken = synthSecret('ghp');
  process.env[envName] = apiToken;
  const calls: {
    readonly method: string;
    readonly url: string;
    readonly auth: string | null;
    readonly contentType: string | null;
    readonly idemKey: string | null;
    readonly body: string;
  }[] = [];
  const events: StreamRelayOutboxEvent[] = [];
  const pathState = new Map<string, StreamPath>([
    ['stage-main', {
      name: 'stage-main',
      sourceProtocol: 'rtmp',
      ready: false,
      publisher: null,
      restreamTargets: [],
      maxReaders: 120,
      tracks: ['H264'],
    }],
  ]);
  let returnEmptyWrite = false;
  let forceError: { readonly status: number; readonly body: string } | null = null;

  const fakeFetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    assert.equal(init?.redirect, 'manual');
    assert.ok(init?.signal instanceof AbortSignal);
    calls.push({
      method,
      url: urlStr,
      auth: headers.get('authorization'),
      contentType: headers.get('content-type'),
      idemKey: headers.get('idempotency-key'),
      body,
    });

    if (forceError !== null) {
      return new Response(forceError.body, { status: forceError.status });
    }
    const parsed = new URL(urlStr);
    if (method === 'GET' && parsed.pathname === '/v3/paths/list') {
      return Response.json({ items: [...pathState.values()] });
    }
    if (method === 'GET' && parsed.pathname.startsWith('/v3/paths/get/')) {
      const name = decodeURIComponent(parsed.pathname.slice('/v3/paths/get/'.length));
      const p = pathState.get(name);
      return p === undefined ? Response.json({ error: 'not found' }, { status: 404 }) : Response.json(p);
    }
    if (method === 'POST' && parsed.pathname.startsWith('/v3/config/paths/add/')) {
      const name = decodeURIComponent(parsed.pathname.slice('/v3/config/paths/add/'.length));
      const payload = JSON.parse(body) as { readonly sourceProtocol: 'rtmp' | 'srt' | 'webrtc'; readonly maxReaders: number };
      const created: StreamPath = {
        name, sourceProtocol: payload.sourceProtocol, ready: false, publisher: null, restreamTargets: [], maxReaders: payload.maxReaders, tracks: [],
      };
      pathState.set(name, created);
      return returnEmptyWrite ? new Response('', { status: 200 }) : Response.json(created);
    }
    if (method === 'PATCH' && parsed.pathname.startsWith('/v3/config/paths/patch/')) {
      const name = decodeURIComponent(parsed.pathname.slice('/v3/config/paths/patch/'.length));
      const cur = pathState.get(name);
      if (cur === undefined) return Response.json({ error: 'missing' }, { status: 404 });
      const patch = JSON.parse(body) as Record<string, unknown>;
      const next: StreamPath = {
        ...cur,
        ...(typeof patch['ready'] === 'boolean' ? { ready: patch['ready'] } : {}),
        ...('publisher' in patch ? { publisher: patch['publisher'] as StreamPath['publisher'] } : {}),
        ...(Array.isArray(patch['restreamTargets'])
          ? {
            restreamTargets: patch['restreamTargets'].map((t: Record<string, unknown>) => ({
              id: t['id'] as string,
              protocol: t['protocol'] as 'rtmp' | 'srt' | 'webrtc',
              endpoint: t['endpoint'] as string,
              hasCredentials: Boolean(t['hasCredentials']),
            })),
          }
          : {}),
      };
      pathState.set(name, next);
      return returnEmptyWrite ? new Response('', { status: 200 }) : Response.json(next);
    }
    if (method === 'DELETE' && parsed.pathname.startsWith('/v3/config/paths/delete/')) {
      const name = decodeURIComponent(parsed.pathname.slice('/v3/config/paths/delete/'.length));
      pathState.delete(name);
      return new Response('', { status: 200 });
    }
    return Response.json({ error: 'unexpected route' }, { status: 500 });
  };

  try {
    const live = createStreamRelayAdapter({
      mode: 'live',
      liveBaseUrl: 'http://127.0.0.1:9997///',
      apiTokenEnv: envName,
      requestTimeoutMs: 2_000,
      fetchImpl: fakeFetch,
      now: () => '2026-12-25T11:00:00Z',
      onOutboxEvent: (ev) => events.push(ev),
    });

    const list = await live.listPaths(READER);
    assert.equal(list.length, 1);
    assert.equal(calls[0]?.url, 'http://127.0.0.1:9997/v3/paths/list');
    assert.equal(calls[0]?.auth, `Bearer ${apiToken}`);
    assert.equal(calls[0]?.contentType, 'application/json');

    const created = await live.createPath(PUBLISHER, { name: 'live-two', sourceProtocol: 'srt', maxReaders: 40 });
    assert.equal(created.sourceProtocol, 'srt');
    assert.equal(created.maxReaders, 40);
    returnEmptyWrite = true;
    const createdEmpty = await live.createPath(PUBLISHER, { name: 'live-three' });
    assert.equal(createdEmpty.name, 'live-three');
    assert.equal(createdEmpty.ready, false);
    assert.equal(createdEmpty.maxReaders, 100);
    returnEmptyWrite = false;

    const rtmpKey = synthRtmpKey();
    const srtPass = synthPassphrase();
    const started = await live.startPublish(PUBLISHER, {
      path: 'stage-main',
      publisherId: 'pub-live-1',
      protocol: 'rtmp',
      idempotencyKey: 'live-start-001',
      streamKey: rtmpKey,
      srtPassphrase: srtPass,
    });
    assert.equal(started.ready, true);
    const startCall = calls.findLast((c) => c.method === 'PATCH');
    assert.equal(startCall?.contentType, 'application/json');
    assert.equal(startCall?.idemKey, 'live-start-001');
    const startWire = JSON.parse(startCall?.body ?? '{}') as Record<string, unknown>;
    assert.equal(startWire['streamKey'], rtmpKey);
    assert.equal(startWire['srtPassphrase'], srtPass);
    assert.equal(JSON.stringify(started).includes(rtmpKey), false);
    assert.equal(JSON.stringify(started).includes(srtPass), false);
    const replay = await live.startPublish(PUBLISHER, {
      path: 'stage-main',
      publisherId: 'pub-live-1',
      protocol: 'rtmp',
      idempotencyKey: 'live-start-001',
      streamKey: rtmpKey,
      srtPassphrase: srtPass,
    });
    assert.deepEqual(replay, started);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.payload['hasCredentials'], true);
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'bad id', protocol: 'rtmp', idempotencyKey: 'live-bad-id',
    }), isCode('BAD_INPUT', 'publisherId'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-1', protocol: 'ftp' as 'rtmp', idempotencyKey: 'live-bad-p',
    }), isCode('BAD_INPUT', 'protocol'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-1', protocol: 'rtmp', idempotencyKey: 'bad key',
    }), isCode('BAD_INPUT', 'idempotencyKey'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-1', protocol: 'rtmp', idempotencyKey: 'live-bad-sk', streamKey: 'bad key',
    }), isCode('BAD_INPUT', 'streamKey'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-1', protocol: 'srt', idempotencyKey: 'live-bad-sp', srtPassphrase: 'bad pass',
    }), isCode('BAD_INPUT', 'srtPassphrase'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-1', protocol: 'srt', idempotencyKey: 'live-start-001',
    }), isCode('IDEMPOTENCY_CONFLICT'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main',
      publisherId: 'pub-live-1',
      protocol: 'rtmp',
      idempotencyKey: 'live-start-001',
      streamKey: rtmpKey,
      srtPassphrase: 'other-passphrase',
    }), isCode('IDEMPOTENCY_CONFLICT'));
    await assert.rejects(() => live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-2', protocol: 'rtmp', idempotencyKey: 'live-start-002',
    }), isCode('CONFLICT'));

    await assert.rejects(() => live.addRestreamTarget(PUBLISHER, {
      path: 'stage-main', id: 'bad id', protocol: 'rtmp', endpoint: 'rtmps://relay.example.com/live',
    }), isCode('BAD_INPUT', 'target.id'));
    await assert.rejects(() => live.addRestreamTarget(PUBLISHER, {
      path: 'stage-main', id: 't-sk', protocol: 'rtmp', endpoint: 'rtmps://relay.example.com/live', streamKey: 'bad key',
    }), isCode('BAD_INPUT', 'streamKey'));
    await assert.rejects(() => live.addRestreamTarget(PUBLISHER, {
      path: 'stage-main', id: 't-sp', protocol: 'srt', endpoint: 'srt://relay.example.com:8890', srtPassphrase: 'bad pass',
    }), isCode('BAD_INPUT', 'srtPassphrase'));
    const withTarget = await live.addRestreamTarget(PUBLISHER, {
      path: 'stage-main',
      id: 'out-1',
      protocol: 'rtmp',
      endpoint: 'rtmps://relay.example.com/live',
      streamKey: rtmpKey,
      srtPassphrase: srtPass,
    });
    assert.equal(withTarget.restreamTargets[0]?.hasCredentials, true);
    const addTargetCall = calls.findLast((c) => c.method === 'PATCH');
    assert.equal(addTargetCall?.contentType, 'application/json');
    assert.equal(addTargetCall?.body.includes(srtPass), true);
    await assert.rejects(() => live.addRestreamTarget(PUBLISHER, {
      path: 'stage-main',
      id: 'out-1',
      protocol: 'rtmp',
      endpoint: 'rtmps://relay.example.com/live',
    }), isCode('CONFLICT'));
    returnEmptyWrite = true;
    await assert.rejects(() => live.removeRestreamTarget(PUBLISHER, {
      path: 'stage-main', targetId: 'bad id',
    }), isCode('BAD_INPUT', 'targetId'));
    const removed = await live.removeRestreamTarget(PUBLISHER, { path: 'stage-main', targetId: 'out-1' });
    assert.equal(removed.restreamTargets.length, 0);
    returnEmptyWrite = false;
    await assert.rejects(() => live.removeRestreamTarget(PUBLISHER, {
      path: 'stage-main', targetId: 'missing',
    }), isCode('NOT_FOUND'));

    await assert.rejects(() => live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'bad id', idempotencyKey: 'live-stop-bad-id',
    }), isCode('BAD_INPUT', 'publisherId'));
    await assert.rejects(() => live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-1', idempotencyKey: 'bad key',
    }), isCode('BAD_INPUT', 'idempotencyKey'));
    await assert.rejects(() => live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'wrong-pub', idempotencyKey: 'live-stop-wrong',
    }), isCode('CONFLICT'));
    returnEmptyWrite = true;
    const stopped = await live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-1', idempotencyKey: 'live-stop-001',
    });
    returnEmptyWrite = false;
    assert.equal(stopped.ready, false);
    assert.equal(stopped.publisher, null);
    const stopCall = calls.findLast((c) => c.method === 'PATCH');
    assert.equal(JSON.parse(stopCall?.body ?? '{}')['ready'], false);
    const stopReplay = await live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-1', idempotencyKey: 'live-stop-001',
    });
    assert.deepEqual(stopReplay, stopped);
    assert.equal(events.length, 2);
    assert.equal(events[1]?.idempotencyKey, 'live-stop-001');
    await assert.rejects(() => live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-other', idempotencyKey: 'live-stop-001',
    }), isCode('IDEMPOTENCY_CONFLICT'));
    await assert.rejects(() => live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-1', idempotencyKey: 'live-stop-idle',
    }), isCode('CONFLICT'));

    returnEmptyWrite = true;
    const startedEmpty = await live.startPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-empty', protocol: 'webrtc', idempotencyKey: 'live-start-empty',
    });
    returnEmptyWrite = false;
    assert.equal(startedEmpty.ready, true);
    assert.equal(startedEmpty.publisher?.publisherId, 'pub-live-empty');
    assert.equal(events[2]?.payload['hasCredentials'], false);
    const startEmptyWire = JSON.parse(calls.findLast((c) => c.method === 'PATCH')?.body ?? '{}') as Record<string, unknown>;
    assert.equal('streamKey' in startEmptyWire, false);
    assert.equal('srtPassphrase' in startEmptyWire, false);

    await live.deletePath(PUBLISHER, 'live-two');
    assert.equal(pathState.has('live-two'), false);

    forceError = { status: 401, body: JSON.stringify({ error: `bad auth ${apiToken} stream_key=${rtmpKey}` }) };
    await assert.rejects(() => live.getPath(READER, 'stage-main'), (err: unknown) => {
      return err instanceof StreamRelayAdapterError
        && err.code === 'DENIED'
        && err.message.includes('failed fetching stream path "stage-main"')
        && !err.message.includes(apiToken)
        && !err.message.includes(rtmpKey)
        && err.message.includes('stream_key=[REDACTED]');
    });

    forceError = { status: 403, body: JSON.stringify({ error: 'forbidden' }) };
    await assert.rejects(() => live.createPath(PUBLISHER, { name: 'err-create' }), isCode('DENIED', 'failed creating stream path "err-create"'));
    forceError = { status: 404, body: JSON.stringify({ error: 'missing' }) };
    await assert.rejects(() => live.deletePath(PUBLISHER, 'err-del'), isCode('NOT_FOUND', 'failed deleting stream path "err-del"'));
    forceError = { status: 409, body: JSON.stringify({ error: 'conflict' }) };
    await assert.rejects(() => live.stopPublish(PUBLISHER, {
      path: 'stage-main', publisherId: 'pub-live-empty', idempotencyKey: 'live-stop-err',
    }), isCode('CONFLICT', 'failed fetching stream path "stage-main"'));
    forceError = { status: 400, body: JSON.stringify({ error: 'bad' }) };
    await assert.rejects(() => live.getPath(READER, 'stage-main'), isCode('BAD_INPUT'));
    forceError = { status: 422, body: JSON.stringify({ error: 'unprocessable' }) };
    await assert.rejects(() => live.getPath(READER, 'stage-main'), isCode('BAD_INPUT'));
    forceError = { status: 502, body: 'not-json' };
    await assert.rejects(() => live.getPath(READER, 'stage-main'), isCode('UPSTREAM', '(HTTP 502)'));
    forceError = null;
  } finally {
    delete process.env[envName];
  }
});

test('live mode handles malformed responses, secret redaction, and default loopback fetch', async () => {
  const apiToken = synthSecret('ghp');
  const rtmpKey = synthRtmpKey();
  const srtPass = synthPassphrase();
  const basePath: StreamPath = {
    name: 'stage-main',
    sourceProtocol: 'rtmp',
    ready: false,
    publisher: null,
    restreamTargets: [],
    maxReaders: 120,
    tracks: ['H264'],
  };

  const badPathLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'https://relay.example.com:9997',
    fetchImpl: async (u) => {
      const s = typeof u === 'string' ? u : u instanceof URL ? u.href : u.url;
      if (s.includes('/v3/paths/list')) return Response.json({ items: [{ ...basePath, name: 'bad path' }] });
      if (s.includes('/v3/paths/get/')) return Response.json({ ...basePath, name: 'bad path' });
      return Response.json({ wrong: true });
    },
  });
  await assert.rejects(() => badPathLive.listPaths(READER), isCode('BAD_INPUT'));
  await assert.rejects(() => badPathLive.getPath(READER, 'stage-main'), isCode('BAD_INPUT'));

  const badListLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'https://relay.example.com:9997',
    fetchImpl: async () => Response.json({ wrong: true }),
  });
  await assert.rejects(() => badListLive.listPaths(READER), isCode('UPSTREAM'));

  let capturedAuth: string | null = 'unset';
  const noEnvLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'http://localhost:9997',
    fetchImpl: async (_u, init) => {
      capturedAuth = new Headers(init?.headers).get('authorization');
      return Response.json({ items: [] });
    },
  });
  assert.deepEqual(await noEnvLive.listPaths(READER), []);
  assert.equal(capturedAuth, null);

  const noEnvErrLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'http://localhost:9997',
    fetchImpl: async () => new Response(JSON.stringify({ error: 'plain error' }), { status: 401 }),
  });
  await assert.rejects(() => noEnvErrLive.getPath(READER, 'stage-main'), isCode('DENIED', ': plain error)'));

  const findSecretErrLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'https://relay.example.com:9997',
    fetchImpl: async () => new Response(JSON.stringify({ error: `leaked ${apiToken}` }), { status: 401 }),
  });
  await assert.rejects(() => findSecretErrLive.getPath(READER, 'stage-main'), (err: unknown) => {
    return isCode('DENIED', '[REDACTED]')(err) && err instanceof Error && !err.message.includes(apiToken);
  });

  const leakAddRemoveLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'https://relay.example.com:9997',
    fetchImpl: async (u) => {
      const str = typeof u === 'string' ? u : u instanceof URL ? u.href : u.url;
      if (str.includes('/v3/paths/get/')) {
        return Response.json({
          ...basePath,
          restreamTargets: [{ id: 'rm-1', protocol: 'rtmp', endpoint: 'rtmps://relay.example.com/live', hasCredentials: false }],
        });
      }
      return new Response(JSON.stringify({ error: `rejected ${rtmpKey} ${srtPass}` }), { status: 400 });
    },
  });
  await assert.rejects(() => leakAddRemoveLive.addRestreamTarget(PUBLISHER, {
    path: 'stage-main',
    id: 'add-err',
    protocol: 'rtmp',
    endpoint: 'rtmps://relay.example.com/live',
    streamKey: rtmpKey,
    srtPassphrase: srtPass,
  }), (err: unknown) => {
    return isCode('BAD_INPUT', 'failed adding restream target "add-err" on "stage-main"')(err)
      && err instanceof Error
      && !err.message.includes(rtmpKey)
      && !err.message.includes(srtPass)
      && err.message.includes('rejected [REDACTED] [REDACTED]');
  });
  await assert.rejects(() => leakAddRemoveLive.removeRestreamTarget(PUBLISHER, {
    path: 'stage-main', targetId: 'rm-1',
  }), isCode('BAD_INPUT', 'failed removing restream target "rm-1" on "stage-main"'));

  const leakTestLive = createStreamRelayAdapter({
    mode: 'live',
    liveBaseUrl: 'https://relay.example.com:9997',
    fetchImpl: async (u) => {
      const str = typeof u === 'string' ? u : u instanceof URL ? u.href : u.url;
      if (str.includes('/v3/paths/get/')) return Response.json(basePath);
      return new Response(JSON.stringify({ error: `rejected ${rtmpKey}` }), { status: 400 });
    },
  });
  await assert.rejects(() => leakTestLive.startPublish(PUBLISHER, {
    path: 'stage-main',
    publisherId: 'pub-leak',
    protocol: 'srt',
    idempotencyKey: 'live-leak-001',
    streamKey: rtmpKey,
  }), (err: unknown) => {
    return isCode('BAD_INPUT', 'failed starting publish on "stage-main"')(err)
      && err instanceof Error
      && !err.message.includes(rtmpKey)
      && err.message.includes('rejected [REDACTED]');
  });

  let seenPostContentType: string | undefined;
  let seenPostName: unknown;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.endsWith('/redir')) {
        res.writeHead(302, { location: '/v3/paths/list' });
        res.end();
        return;
      }
      if (req.method === 'POST') {
        seenPostContentType = req.headers['content-type'];
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        seenPostName = parsedBody['name'];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          name: 'loopback-http',
          sourceProtocol: 'rtmp',
          ready: false,
          publisher: null,
          restreamTargets: [],
          maxReaders: 100,
          tracks: [],
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [] }));
    });
  });
  await new Promise<void>((res) => { server.listen(0, '127.0.0.1', () => { res(); }); });
  try {
    const addr = server.address() as AddressInfo;
    const defaultFetchLive = createStreamRelayAdapter({
      mode: 'live',
      liveBaseUrl: `http://127.0.0.1:${addr.port}`,
      requestTimeoutMs: 5_000,
    });
    assert.deepEqual(await defaultFetchLive.listPaths(READER), []);
    const posted = await defaultFetchLive.createPath(PUBLISHER, { name: 'loopback-http' });
    assert.equal(posted.name, 'loopback-http');
    assert.equal(seenPostContentType, 'application/json');
    assert.equal(seenPostName, 'loopback-http');
    await assert.rejects(() => defaultFetchLive.getPath(READER, 'redir'), isCode('UPSTREAM', '(HTTP 302)'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((res) => { server.close(() => { res(); }); });
  }
});
