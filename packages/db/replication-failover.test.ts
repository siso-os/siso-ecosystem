import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  FAILOVER_DRILL_SCHEMA,
  computeLsnGapBytes,
  evaluateFailoverDrill,
  isSha256Hex,
  parseFailoverDrillInput,
  parsePgLsn,
  runDataResilienceCli,
  type ReplicationFailoverInput,
} from './index.ts';

const VALID_SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

function makeCleanPostgresDrill(): ReplicationFailoverInput {
  return {
    clusterId: 'pg-prod-eu-1',
    engine: 'postgres',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    replicationLagSeconds: 1.2,
    primaryLsn: '0/05000400',
    replicaLsn: '0/05000000',
    unarchivedWalSegments: 0,
    promoteSeconds: 12,
    reconnectSeconds: 6,
    writablePrimaryCount: 1,
    fencing: {
      method: 'stonith',
      fencingToken: 'fence-epoch-42-node-b',
      primaryDemotedBeforePromote: true,
      stonithOrDemotionVerified: true,
      previousEpoch: 41,
      promotedEpoch: 42,
    },
    restoreReceipt: {
      receiptId: 'drill-2026-06-05',
      completedAt: '2026-06-05T12:00:00.000Z',
      backupLocation: 's3://offsite-backups-eu/pg-prod-eu-1/2026-06-05.tar.zst',
      offsite: true,
      restoreDurationSeconds: 145,
      expectedSha256: VALID_SHA,
      actualSha256: VALID_SHA,
      tableParity: [
        { table: 'ledger_entries', expectedRows: 125_400, restoredRows: 125_400 },
        { table: 'accounts', expectedRows: 4_120, restoredRows: 4_120 },
      ],
    },
  };
}

test('clean Postgres failover drill with LSN pair, fencing, and 10-day off-site restore passes', () => {
  const report = evaluateFailoverDrill(makeCleanPostgresDrill());
  assert.equal(report.schema, FAILOVER_DRILL_SCHEMA);
  assert.equal(report.ok, true);
  assert.deepEqual(report.violations, []);
  assert.deepEqual(report.checks, {
    rpo: true,
    rto: true,
    splitBrainSafe: true,
    restoreProof: true,
  });
  assert.equal(report.metrics.walLsnGapBytes, 1024);
  assert.equal(report.metrics.rtoTotalSeconds, 18);
  assert.equal(report.metrics.restoreDrillAgeDays, 10);
  assert.equal(report.metrics.tablesVerified, 2);
  assert.equal(report.metrics.rowsVerified, 129_520);
});

test('clean SQLite Litestream/WAL replication failover drill passes', () => {
  const drill: ReplicationFailoverInput = {
    clusterId: 'sqlite-edge-1',
    engine: 'sqlite',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    replicationLagSeconds: 0.8,
    walLsnGapBytes: 4096,
    unarchivedWalSegments: 0,
    promoteSeconds: 3,
    reconnectSeconds: 2,
    writablePrimaryCount: 1,
    fencing: {
      method: 'lease-fence',
      fencingToken: 'sqlite-lease-99',
      primaryDemotedBeforePromote: true,
      stonithOrDemotionVerified: true,
      previousEpoch: 98,
      promotedEpoch: 99,
    },
    restoreReceipt: {
      receiptId: 'sqlite-restore-2026-06-10',
      completedAt: '2026-06-10T12:00:00.000Z',
      backupLocation: 'r2://offsite-sqlite/edge-1/snap.db',
      offsite: true,
      restoreDurationSeconds: 14,
      expectedSha256: VALID_SHA,
      actualSha256: VALID_SHA,
      tableParity: [{ table: 'events', expectedRows: 50_000, restoredRows: 50_000 }],
    },
  };
  const report = evaluateFailoverDrill(drill);
  assert.equal(report.ok, true);
  assert.equal(report.engine, 'sqlite');
  assert.equal(report.metrics.walLsnGapBytes, 4096);
});

test('planted split-brain (2 writable primaries) fails closed immediately', () => {
  const drill: ReplicationFailoverInput = {
    ...makeCleanPostgresDrill(),
    writablePrimaryCount: 2,
  };
  const report = evaluateFailoverDrill(drill);
  assert.equal(report.ok, false);
  assert.equal(report.checks.splitBrainSafe, false);
  assert.ok(report.violations.some((v) => v.code === 'SPLIT_BRAIN_DETECTED' && v.actual === 2));
});

test('planted missing STONITH/demotion fencing proof or non-monotonic epoch fails closed', () => {
  const noFencing = evaluateFailoverDrill({
    ...makeCleanPostgresDrill(),
    fencing: {
      method: 'primary-demotion',
      fencingToken: '',
      primaryDemotedBeforePromote: false,
      stonithOrDemotionVerified: false,
      previousEpoch: 42,
      promotedEpoch: 42,
    },
  });
  assert.equal(noFencing.ok, false);
  assert.equal(noFencing.checks.splitBrainSafe, false);
  assert.ok(noFencing.violations.some((v) => v.code === 'MISSING_FENCING_PROOF'));
  assert.ok(noFencing.violations.some((v) => v.code === 'FENCING_EPOCH_NOT_MONOTONIC'));
});

test('planted RPO lag breach, WAL/LSN gap breach, and unarchived WAL segments fail closed', () => {
  const report = evaluateFailoverDrill({
    ...makeCleanPostgresDrill(),
    replicationLagSeconds: 19.5,
    primaryLsn: '0/08000000',
    replicaLsn: '0/05000000',
    unarchivedWalSegments: 3,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.rpo, false);
  assert.ok(report.violations.some((v) => v.code === 'RPO_LAG_EXCEEDED'));
  assert.ok(report.violations.some((v) => v.code === 'WAL_LSN_GAP_EXCEEDED'));
  assert.ok(report.violations.some((v) => v.code === 'UNARCHIVED_WAL_SEGMENTS'));
});

test('planted RTO breach (promoteSeconds + reconnectSeconds > maxRtoSeconds) fails closed', () => {
  const report = evaluateFailoverDrill({
    ...makeCleanPostgresDrill(),
    promoteSeconds: 45,
    reconnectSeconds: 22,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.rto, false);
  assert.equal(report.metrics.rtoTotalSeconds, 67);
  assert.ok(report.violations.some((v) => v.code === 'RTO_EXCEEDED' && v.actual === 67 && v.limit === 60));
});

test('planted stale 45-day restore drill receipt fails closed against 30-day default', () => {
  const base = makeCleanPostgresDrill();
  assert.ok(base.restoreReceipt);
  const report = evaluateFailoverDrill({
    ...base,
    restoreReceipt: {
      ...base.restoreReceipt,
      completedAt: '2026-05-01T12:00:00.000Z',
    },
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.restoreProof, false);
  assert.equal(report.metrics.restoreDrillAgeDays, 45);
  assert.ok(report.violations.some((v) => v.code === 'RESTORE_DRILL_STALE' && v.limit === 30));
});

test('planted restore SHA-256 checksum mismatch fails closed', () => {
  const base = makeCleanPostgresDrill();
  assert.ok(base.restoreReceipt);
  const report = evaluateFailoverDrill({
    ...base,
    restoreReceipt: {
      ...base.restoreReceipt,
      actualSha256: OTHER_SHA,
    },
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.restoreProof, false);
  assert.ok(report.violations.some((v) => v.code === 'RESTORE_CHECKSUM_MISMATCH'));
});

test('planted restore row-count parity mismatch, local-only backup, and 0s restore duration fail closed', () => {
  const base = makeCleanPostgresDrill();
  assert.ok(base.restoreReceipt);
  const report = evaluateFailoverDrill({
    ...base,
    restoreReceipt: {
      ...base.restoreReceipt,
      offsite: false,
      restoreDurationSeconds: 0,
      tableParity: [{ table: 'ledger_entries', expectedRows: 125_400, restoredRows: 125_398 }],
    },
  });
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'RESTORE_NOT_OFFSITE'));
  assert.ok(report.violations.some((v) => v.code === 'RESTORE_DURATION_EXCEEDED'));
  assert.ok(report.violations.some((v) => v.code === 'RESTORE_ROW_COUNT_MISMATCH'));
});

test('missing restore receipt fails closed when requireRestoreProof is default true', () => {
  const base = makeCleanPostgresDrill();
  const { restoreReceipt: _omitted, ...withoutReceipt } = base;
  const report = evaluateFailoverDrill(withoutReceipt);
  assert.equal(report.ok, false);
  assert.equal(report.checks.restoreProof, false);
  assert.ok(report.violations.some((v) => v.code === 'RESTORE_RECEIPT_MISSING'));
});

test('parsePgLsn, computeLsnGapBytes, isSha256Hex, and parseFailoverDrillInput validate boundaries', () => {
  assert.equal(parsePgLsn('0/1000'), 0x1000n);
  assert.equal(parsePgLsn('1/0'), 0x1_0000_0000n);
  assert.equal(parsePgLsn('not-an-lsn'), null);
  assert.equal(computeLsnGapBytes('0/2000', '0/1000'), 0x1000n);
  assert.equal(computeLsnGapBytes('0/1000', '0/2000'), -0x1000n);
  assert.equal(isSha256Hex(VALID_SHA), true);
  assert.equal(isSha256Hex('short'), false);

  const parsedOk = parseFailoverDrillInput(makeCleanPostgresDrill());
  assert.equal(parsedOk.ok, true);
  const parsedBad = parseFailoverDrillInput({ clusterId: 'x', engine: 'mysql' });
  assert.equal(parsedBad.ok, false);
});

test('runDataResilienceCli failover subcommand returns 0 on clean, 1 on split-brain, and 2 on bad args/input', (t) => {
  const dir = makeTmp(t);
  const cleanFile = join(dir, 'clean-drill.json');
  const splitFile = join(dir, 'split-drill.json');
  const badFile = join(dir, 'bad.json');
  writeFileSync(cleanFile, JSON.stringify(makeCleanPostgresDrill()));
  writeFileSync(splitFile, JSON.stringify({ ...makeCleanPostgresDrill(), writablePrimaryCount: 2 }));
  writeFileSync(badFile, JSON.stringify({ broken: true }));

  const run = (argv: readonly string[]) => {
    const out: string[] = [];
    const errLines: string[] = [];
    const code = runDataResilienceCli(argv, {
      out: (line) => { out.push(line); },
      err: (line) => { errLines.push(line); },
    });
    return { code, out: out.join('\n'), err: errLines.join('\n') };
  };

  const pass = run(['failover', '--input', cleanFile, '--json']);
  assert.equal(pass.code, 0);
  assert.match(pass.out, /"siso\.failover-drill\/1"/);

  const fail = run(['failover', '--input', splitFile]);
  assert.equal(fail.code, 1);
  assert.match(fail.out, /SPLIT_BRAIN_DETECTED/);

  assert.equal(run(['failover', '--input', badFile]).code, 2);
  assert.equal(run(['failover']).code, 2);
  assert.equal(run(['unknown-subcmd']).code, 2);
});
