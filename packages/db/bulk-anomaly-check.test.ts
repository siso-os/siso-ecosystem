import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  BULK_ANOMALY_SCHEMA,
  buildBulkAnomalySql,
  canonicalPayloadFingerprint,
  detectBulkAnomalies,
  parseMonotonicId,
  parseTimestampMs,
  runBulkAnomalyCli,
  type BulkRow,
} from './index.ts';

test('normal organic event stream passes with zero anomaly findings', () => {
  const baseMs = Date.parse('2026-06-01T10:00:00.000Z');
  const rows: BulkRow[] = [
    { id: 101, timestamp: baseMs, payload: { amountCents: 1500, actorId: 'a1', kind: 'sale' } },
    { id: 102, timestamp: baseMs + 4_200, payload: { amountCents: 2200, actorId: 'a2', kind: 'sale' } },
    { id: 103, timestamp: baseMs + 11_800, payload: { amountCents: 900, actorId: 'a3', kind: 'refund' } },
    { id: 105, timestamp: baseMs + 19_500, payload: { amountCents: 4500, actorId: 'a4', kind: 'sale' } },
    { id: 106, timestamp: baseMs + 31_000, payload: { amountCents: 1500, actorId: 'a5', kind: 'sale' } },
  ];
  const report = detectBulkAnomalies(rows);
  assert.equal(report.schema, BULK_ANOMALY_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.rowsScanned, 5);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.counts, {
    'identical-timestamp-cluster': 0,
    'monotonic-id-jump': 0,
    'synthetic-duplicate-burst': 0,
    'malformed-timestamp': 0,
  });
});

test('detects identical-timestamp cluster at or above threshold N', () => {
  const ts = '2026-06-01T12:00:00.000Z';
  const rows: BulkRow[] = [
    { id: 1, timestamp: '2026-06-01T11:59:58.000Z', payload: { k: 'a' } },
    { id: 2, timestamp: ts, payload: { k: 'b' } },
    { id: 3, timestamp: ts, payload: { k: 'c' } },
    { id: 4, timestamp: ts, payload: { k: 'd' } },
    { id: 5, timestamp: ts, payload: { k: 'e' } },
    { id: 6, timestamp: ts, payload: { k: 'f' } },
  ];
  const report = detectBulkAnomalies(rows, { identicalTimestampThreshold: 5 });
  assert.equal(report.ok, false);
  assert.equal(report.counts['identical-timestamp-cluster'], 1);
  const finding = report.findings[0];
  assert.ok(finding);
  assert.equal(finding.kind, 'identical-timestamp-cluster');
  assert.equal(finding.count, 5);
  assert.deepEqual(finding.rowIndices, [1, 2, 3, 4, 5]);
  assert.equal(finding.severity, 'warning');

  // Double threshold escalates to critical.
  const huge = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, timestamp: ts, payload: { n: i } }));
  const critical = detectBulkAnomalies(huge, { identicalTimestampThreshold: 5 });
  assert.equal(critical.findings[0]?.severity, 'critical');
});

test('detects abnormal monotonic ID jumps using bigint arithmetic without false-positiving on small gaps', () => {
  const baseMs = Date.parse('2026-06-01T12:00:00.000Z');
  const rows: BulkRow[] = [
    { id: '1000', timestamp: baseMs },
    { id: '1001', timestamp: baseMs + 1000 },
    { id: '1002', timestamp: baseMs + 2000 },
    { id: '1003', timestamp: baseMs + 3000 },
    { id: '501003', timestamp: baseMs + 4000 },
    { id: '501004', timestamp: baseMs + 5000 },
  ];
  const report = detectBulkAnomalies(rows);
  assert.equal(report.ok, false);
  assert.equal(report.counts['monotonic-id-jump'], 1);
  const jump = report.findings.find((f) => f.kind === 'monotonic-id-jump');
  assert.ok(jump);
  assert.equal(jump.severity, 'critical');
  assert.equal(jump.prevId, '1003');
  assert.equal(jump.nextId, '501003');
  assert.equal(jump.delta, '500000');
  assert.equal(jump.baselineStep, '1');
});

test('detects synthetic duplicate-content bursts within the sliding time window and ignores volatile keys', () => {
  const baseMs = Date.parse('2026-06-01T13:00:00.000Z');
  const rows: BulkRow[] = [
    { id: 1, timestamp: baseMs, payload: { id: 1, amountCents: 9900, sku: 'plan-a', createdAt: 't1' } },
    { id: 2, timestamp: baseMs + 5_000, payload: { id: 2, sku: 'plan-a', amountCents: 9900, createdAt: 't2' } },
    { id: 3, timestamp: baseMs + 12_000, payload: { id: 3, amountCents: 9900, sku: 'plan-a', createdAt: 't3' } },
    { id: 4, timestamp: baseMs + 18_000, payload: { id: 4, amountCents: 9900, sku: 'plan-a', createdAt: 't4' } },
  ];
  const report = detectBulkAnomalies(rows, { duplicateBurstThreshold: 3, duplicateBurstWindowMs: 30_000 });
  assert.equal(report.ok, false);
  assert.equal(report.counts['synthetic-duplicate-burst'], 1);
  const burst = report.findings[0];
  assert.ok(burst);
  assert.equal(burst.count, 4);
  assert.deepEqual(burst.rowIndices, [0, 1, 2, 3]);
  assert.equal(burst.fingerprintHash, canonicalPayloadFingerprint({ amountCents: 9900, sku: 'plan-a' }));

  // Same content spread far outside the window does not trigger a burst.
  const spaced: BulkRow[] = [
    { id: 1, timestamp: baseMs, payload: { amountCents: 9900, sku: 'plan-a' } },
    { id: 2, timestamp: baseMs + 120_000, payload: { amountCents: 9900, sku: 'plan-a' } },
    { id: 3, timestamp: baseMs + 240_000, payload: { amountCents: 9900, sku: 'plan-a' } },
  ];
  assert.equal(detectBulkAnomalies(spaced, { duplicateBurstThreshold: 3, duplicateBurstWindowMs: 30_000 }).ok, true);
});

test('fails closed on malformed timestamps and validates SQL query generator identifiers', () => {
  const bad = detectBulkAnomalies([{ id: 1, timestamp: 'not-a-date' }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.counts['malformed-timestamp'], 1);
  assert.equal(parseTimestampMs('2026-06-01T00:00:00Z'), Date.parse('2026-06-01T00:00:00Z'));
  assert.equal(parseMonotonicId('9007199254740993'), 9007199254740993n);
  assert.equal(parseMonotonicId('not-a-num'), null);

  const sqlOk = buildBulkAnomalySql({ table: 'ledger_entries', idColumn: 'entry_id', timestampColumn: 'created_at' });
  assert.ok(sqlOk.ok);
  assert.match(sqlOk.value.identicalTimestampClusters.text, /FROM "ledger_entries"/);
  assert.deepEqual(sqlOk.value.identicalTimestampClusters.params, [5]);
  assert.match(sqlOk.value.monotonicIdJumps.text, /LAG\("entry_id"\)/);
  assert.deepEqual(sqlOk.value.monotonicIdJumps.params, [1000]);

  const sqlInject = buildBulkAnomalySql({ table: 'ledger_entries; DROP TABLE users--', idColumn: 'id', timestampColumn: 'ts' });
  assert.equal(sqlInject.ok, false);
});

test('runBulkAnomalyCli returns 0 on clean batches, 1 on anomalous batches, and 2 on invalid input', (t) => {
  const dir = makeTmp(t);
  const cleanFile = join(dir, 'clean.json');
  const badFile = join(dir, 'bad.json');
  writeFileSync(cleanFile, JSON.stringify([{ id: 1, timestamp: '2026-06-01T00:00:00Z' }]));
  writeFileSync(badFile, JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ id: i + 1, timestamp: '2026-06-01T00:00:00Z' }))));
  const run = (argv: readonly string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = runBulkAnomalyCli(argv, { out: (l) => { out.push(l); }, err: (l) => { err.push(l); } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  assert.equal(run(['--input', cleanFile, '--json']).code, 0);
  const bad = run(['--input', badFile]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /identical-timestamp-cluster/);
  assert.equal(run([]).code, 2);
});
