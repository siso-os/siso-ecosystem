// Planted-fault and clean tests for packages/db/sync-offline-gate.ts and siso-data-resilience sync CLI.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { makeTmp } from '../../test-support/support.ts';
import {
  SYNC_OFFLINE_SCHEMA,
  canonicalStateHash,
  evaluateOfflineSyncTrace,
  parseOfflineSyncTraceInput,
  runDataResilienceCli,
  type OfflineSyncTraceInput,
} from './index.ts';

function makeCleanOfflineSyncTrace(): OfflineSyncTraceInput {
  const initialState = {
    'invoice-101': { version: 3, fields: { status: 'draft', note: 'v3' }, balanceMinorUnits: 5_000 },
    'task-202': { version: 1, fields: { title: 'Prepare Q3 report', done: false } },
  };
  const baseTrace: OfflineSyncTraceInput = {
    syncId: 'sync-mobile-eu-42',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    conflictStrategy: 'explicit-conflict',
    initialState,
    mutations: [
      {
        mutationId: 'mut-1',
        clientId: 'device-a',
        entityId: 'invoice-101',
        operation: 'charge',
        idempotencyKey: 'idem-inv-101-charge-1',
        baseVersion: 3,
        hlc: { physicalMs: 1_781_524_000_000, logicalCounter: 1, nodeId: 'device-a' },
        amountMinorUnits: 2_500,
        resolution: 'applied',
      },
      {
        mutationId: 'mut-2',
        clientId: 'device-a',
        entityId: 'task-202',
        operation: 'patch',
        idempotencyKey: 'idem-task-202-patch-a',
        baseVersion: 1,
        hlc: { physicalMs: 1_781_524_001_000, logicalCounter: 2, nodeId: 'device-a' },
        fields: { done: true },
        resolution: 'applied',
      },
      {
        mutationId: 'mut-3',
        clientId: 'device-b',
        entityId: 'task-202',
        operation: 'patch',
        idempotencyKey: 'idem-task-202-patch-b',
        baseVersion: 1,
        hlc: { physicalMs: 1_781_524_001_500, logicalCounter: 1, nodeId: 'device-b' },
        fields: { title: 'Prepare Q3 board report' },
        resolution: 'conflict-recorded',
        conflictRecordId: 'conflict-task-202-001',
      },
    ],
    outboxQueue: {
      durableStorage: true,
      pendingCount: 2,
      entries: [
        {
          entryId: 'outbox-1',
          idempotencyKey: 'idem-inv-101-charge-1',
          status: 'acked',
          attempts: 1,
          maxAttempts: 5,
          enqueuedAt: '2026-06-15T11:55:00.000Z',
        },
        {
          entryId: 'outbox-2',
          idempotencyKey: 'idem-task-202-patch-a',
          status: 'retrying',
          attempts: 3,
          maxAttempts: 5,
          backoffMs: [250, 1_000, 4_000],
          enqueuedAt: '2026-06-15T11:50:00.000Z',
        },
        {
          entryId: 'outbox-3',
          idempotencyKey: 'idem-old-failed',
          status: 'dead_letter',
          attempts: 5,
          maxAttempts: 5,
          backoffMs: [200, 800, 3_200, 12_800, 30_000],
          deadLetterAlerted: true,
        },
      ],
    },
  };
  const firstHash = evaluateOfflineSyncTrace(baseTrace).metrics.simulatedFirstPassHash;
  return {
    ...baseTrace,
    replayCheck: {
      firstPassStateHash: firstHash,
      secondPassStateHash: firstHash,
      firstPassRowCount: 2,
      secondPassRowCount: 2,
      duplicateEffectsDetected: 0,
      duplicateChargesDetected: 0,
    },
  };
}

test('clean offline sync trace with explicit conflict record, HLC, replay proof, and durable outbox passes', () => {
  const report = evaluateOfflineSyncTrace(makeCleanOfflineSyncTrace());
  assert.equal(report.schema, SYNC_OFFLINE_SCHEMA);
  assert.equal(report.ok, true);
  assert.deepEqual(report.violations, []);
  assert.deepEqual(report.checks, {
    causalIdentity: true,
    replayIdempotency: true,
    conflictSafety: true,
    queueDurability: true,
  });
  assert.equal(report.metrics.mutationsEvaluated, 3);
  assert.equal(report.metrics.uniqueIdempotencyKeys, 3);
  assert.equal(report.metrics.concurrentConflictsDetected, 1);
  assert.equal(report.metrics.simulatedFirstPassHash, report.metrics.simulatedSecondPassHash);
  assert.equal(report.metrics.deadLetterEntries, 1);
});

test('clean concurrent CRDT merge trace passes without violations', () => {
  const { replayCheck: _replayCheck, ...base } = makeCleanOfflineSyncTrace();
  const trace: OfflineSyncTraceInput = {
    ...base,
    conflictStrategy: 'crdt-merge',
    mutations: [
      {
        mutationId: 'm-crdt-1',
        clientId: 'client-1',
        entityId: 'doc-9',
        operation: 'patch',
        idempotencyKey: 'idem-doc-9-1',
        baseVersion: 4,
        vectorClock: { 'client-1': 5, 'client-2': 2 },
        fields: { tagA: 'on' },
        resolution: 'crdt-merged',
        crdtMergeProof: 'lww-element-set-merge-01',
      },
      {
        mutationId: 'm-crdt-2',
        clientId: 'client-2',
        entityId: 'doc-9',
        operation: 'patch',
        idempotencyKey: 'idem-doc-9-2',
        baseVersion: 4,
        vectorClock: { 'client-1': 4, 'client-2': 3 },
        fields: { tagB: 'on' },
        resolution: 'crdt-merged',
        crdtMergeProof: 'lww-element-set-merge-01',
      },
    ],
  };
  const report = evaluateOfflineSyncTrace(trace);
  assert.equal(report.ok, true);
  assert.equal(report.metrics.concurrentConflictsDetected, 1);
});

test('canonicalStateHash is order-independent across entity and field keys', () => {
  const a = canonicalStateHash({
    b: { version: 2, fields: { z: 1, a: 'ok' } },
    a: { version: 1, fields: { y: true, x: null } },
  });
  const b = canonicalStateHash({
    a: { version: 1, fields: { x: null, y: true } },
    b: { version: 2, fields: { a: 'ok', z: 1 } },
  });
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
});

test('planted fault: missing idempotencyKey triggers both causalIdentity and replay duplicate effect failure', () => {
  const { replayCheck: _replayCheck, ...trace } = makeCleanOfflineSyncTrace();
  const broken: OfflineSyncTraceInput = {
    ...trace,
    mutations: [
      {
        mutationId: 'mut-no-idem',
        clientId: 'device-a',
        entityId: 'invoice-101',
        operation: 'charge',
        baseVersion: 3,
        amountMinorUnits: 1_000,
        resolution: 'applied',
      },
    ],
  };
  const report = evaluateOfflineSyncTrace(broken);
  assert.equal(report.ok, false);
  assert.equal(report.checks.causalIdentity, false);
  assert.equal(report.checks.replayIdempotency, false);
  assert.ok(report.violations.some((v) => v.code === 'MISSING_IDEMPOTENCY_KEY'));
  assert.ok(report.violations.some((v) => v.code === 'REPLAY_DUPLICATE_EFFECT'));
});

test('planted fault: wall-clock-only LWW without causal tie-breaker is rejected', () => {
  const { replayCheck: _replayCheck, ...trace } = makeCleanOfflineSyncTrace();
  const broken: OfflineSyncTraceInput = {
    ...trace,
    conflictStrategy: 'lww-wall-clock',
    mutations: [
      {
        mutationId: 'mut-wall',
        clientId: 'device-a',
        entityId: 'task-202',
        operation: 'patch',
        idempotencyKey: 'idem-wall-1',
        wallClockOnly: true,
        fields: { done: true },
        resolution: 'applied',
      },
    ],
  };
  const report = evaluateOfflineSyncTrace(broken);
  assert.equal(report.ok, false);
  assert.equal(report.checks.causalIdentity, false);
  assert.ok(report.violations.some((v) => v.code === 'WALL_CLOCK_LWW_FORBIDDEN'));
  assert.ok(report.violations.some((v) => v.code === 'MISSING_CAUSAL_CLOCK'));
});

test('planted fault: reusing an idempotencyKey with a conflicting payload fails closed', () => {
  const { replayCheck: _replayCheck, ...trace } = makeCleanOfflineSyncTrace();
  const broken: OfflineSyncTraceInput = {
    ...trace,
    mutations: [
      {
        mutationId: 'mut-a',
        clientId: 'device-a',
        entityId: 'invoice-101',
        operation: 'charge',
        idempotencyKey: 'idem-reused-key',
        baseVersion: 3,
        amountMinorUnits: 500,
      },
      {
        mutationId: 'mut-b',
        clientId: 'device-a',
        entityId: 'invoice-101',
        operation: 'charge',
        idempotencyKey: 'idem-reused-key',
        baseVersion: 3,
        amountMinorUnits: 999,
      },
    ],
  };
  const report = evaluateOfflineSyncTrace(broken);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT'));
});

test('planted fault: replay state hash drift, row drift, and duplicate charges fail closed', () => {
  const trace = makeCleanOfflineSyncTrace();
  const broken: OfflineSyncTraceInput = {
    ...trace,
    replayCheck: {
      firstPassStateHash: 'a'.repeat(64),
      secondPassStateHash: 'b'.repeat(64),
      firstPassRowCount: 10,
      secondPassRowCount: 11,
      duplicateEffectsDetected: 0,
      duplicateChargesDetected: 1,
    },
  };
  const report = evaluateOfflineSyncTrace(broken);
  assert.equal(report.ok, false);
  assert.equal(report.checks.replayIdempotency, false);
  assert.ok(report.violations.some((v) => v.code === 'REPLAY_STATE_HASH_MISMATCH'));
  assert.ok(report.violations.some((v) => v.code === 'REPLAY_ROW_COUNT_DRIFT'));
  assert.ok(report.violations.some((v) => v.code === 'REPLAY_DUPLICATE_EFFECT'));
});

test('planted fault: concurrent offline edits without explicit conflict record or CRDT merge fail closed', () => {
  const { replayCheck: _replayCheck, ...trace } = makeCleanOfflineSyncTrace();
  const broken: OfflineSyncTraceInput = {
    ...trace,
    mutations: [
      {
        mutationId: 'mut-c1',
        clientId: 'client-1',
        entityId: 'doc-7',
        operation: 'patch',
        idempotencyKey: 'idem-c1',
        baseVersion: 2,
        fields: { title: 'A' },
        resolution: 'applied',
      },
      {
        mutationId: 'mut-c2',
        clientId: 'client-2',
        entityId: 'doc-7',
        operation: 'patch',
        idempotencyKey: 'idem-c2',
        baseVersion: 2,
        fields: { title: 'B' },
        resolution: 'silently-dropped',
      },
    ],
  };
  const report = evaluateOfflineSyncTrace(broken);
  assert.equal(report.ok, false);
  assert.equal(report.checks.conflictSafety, false);
  assert.ok(report.violations.some((v) => v.code === 'SILENT_WRITE_DROP'));
  assert.ok(report.violations.some((v) => v.code === 'CONCURRENT_CONFLICT_UNHANDLED'));
});

test('planted fault: non-durable outbox, unbounded retry storm, flat backoff, and unalerted dead-letter fail closed', () => {
  const trace = makeCleanOfflineSyncTrace();
  const broken: OfflineSyncTraceInput = {
    ...trace,
    outboxQueue: {
      durableStorage: false,
      pendingCount: 2_500,
      entries: [
        {
          entryId: 'storm-1',
          status: 'retrying',
          attempts: 15,
          maxAttempts: 99,
          backoffMs: [10, 10, 10],
          enqueuedAt: '2026-06-10T00:00:00.000Z',
        },
        {
          entryId: 'dlq-silent',
          status: 'dead_letter',
          attempts: 5,
          maxAttempts: 5,
          backoffMs: [200, 400, 800, 1_600],
          deadLetterAlerted: false,
        },
        {
          entryId: 'dropped-1',
          status: 'dropped',
          attempts: 2,
          maxAttempts: 5,
          backoffMs: [200, 400],
        },
      ],
    },
  };
  const report = evaluateOfflineSyncTrace(broken);
  assert.equal(report.ok, false);
  assert.equal(report.checks.queueDurability, false);
  const codes = new Set(report.violations.map((v) => v.code));
  assert.ok(codes.has('OUTBOX_NOT_DURABLE'));
  assert.ok(codes.has('OUTBOX_QUEUE_DEPTH_EXCEEDED'));
  assert.ok(codes.has('RETRY_BOUND_EXCEEDED'));
  assert.ok(codes.has('RETRY_BACKOFF_INVALID'));
  assert.ok(codes.has('OUTBOX_ENTRY_STALE'));
  assert.ok(codes.has('DEAD_LETTER_UNALERTED'));
  assert.ok(codes.has('OUTBOX_ENTRY_DROPPED'));
});

test('planted fault: missing outboxQueue telemetry fails closed by default', () => {
  const { outboxQueue: _outboxQueue, ...withoutQueue } = makeCleanOfflineSyncTrace();
  const report = evaluateOfflineSyncTrace(withoutQueue);
  assert.equal(report.ok, false);
  assert.equal(report.checks.queueDurability, false);
  assert.ok(report.violations.some((v) => v.code === 'OUTBOX_TELEMETRY_MISSING'));
});

test('parseOfflineSyncTraceInput rejects malformed payloads without throwing', () => {
  assert.equal(parseOfflineSyncTraceInput(null).ok, false);
  assert.equal(parseOfflineSyncTraceInput({ syncId: '', evaluatedAt: '2026-06-15T00:00:00Z' }).ok, false);
  assert.equal(
    parseOfflineSyncTraceInput({
      syncId: 's1',
      evaluatedAt: '2026-06-15T00:00:00Z',
      conflictStrategy: 'bogus',
      mutations: [],
    }).ok,
    false,
  );
  const okRes = parseOfflineSyncTraceInput(makeCleanOfflineSyncTrace());
  assert.equal(okRes.ok, true);
});

test('CLI siso-data-resilience sync returns exit 0 (clean), 1 (violations), and 2 (bad usage/input)', (t) => {
  const tmp = makeTmp(t, 'siso-sync-cli-');
  const cleanFile = join(tmp, 'clean.json');
  const badFile = join(tmp, 'bad.json');
  const invalidFile = join(tmp, 'invalid.json');

  writeFileSync(cleanFile, JSON.stringify(makeCleanOfflineSyncTrace()));
  writeFileSync(
    badFile,
    JSON.stringify({ ...makeCleanOfflineSyncTrace(), conflictStrategy: 'lww-wall-clock' }),
  );
  writeFileSync(invalidFile, '{"syncId": 123}');

  const outLines: string[] = [];
  const errLines: string[] = [];
  const io = {
    out: (line: string) => { outLines.push(line); },
    err: (line: string) => { errLines.push(line); },
  };

  const exitClean = runDataResilienceCli(['sync', '--input', cleanFile, '--json'], io);
  assert.equal(exitClean, 0);
  const parsedClean = parseStrictJson(outLines.join('\n'));
  assert.equal(parsedClean.ok, true);
  if (parsedClean.ok) {
    assert.ok(isRecord(parsedClean.value));
    assert.equal(parsedClean.value['schema'], SYNC_OFFLINE_SCHEMA);
    assert.equal(parsedClean.value['ok'], true);
  }

  outLines.length = 0;
  const exitFail = runDataResilienceCli(['sync', '--input', badFile, '--json'], io);
  assert.equal(exitFail, 1);
  const parsedFail = parseStrictJson(outLines.join('\n'));
  assert.equal(parsedFail.ok, true);
  if (parsedFail.ok) {
    assert.ok(isRecord(parsedFail.value));
    assert.equal(parsedFail.value['ok'], false);
  }

  errLines.length = 0;
  const exitInvalid = runDataResilienceCli(['sync', '--input', invalidFile], io);
  assert.equal(exitInvalid, 2);
  assert.ok(errLines.some((l) => l.includes('invalid offline sync trace input')));

  const exitUsage = runDataResilienceCli(['sync'], io);
  assert.equal(exitUsage, 2);
});
