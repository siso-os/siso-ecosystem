// Deterministic Postgres/SQLite replication & failover drill evaluator + off-site restore proof verifier.
// Pure: zero wall clock, zero randomness, zero I/O. Fails closed on RPO/RTO breaches, split-brain (2+ writable
// primaries or missing STONITH/demotion fencing), and stale, unverified, or mismatched off-site restore receipts.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord } from '../contract/contract.api.ts';

export const FAILOVER_DRILL_SCHEMA = 'siso.failover-drill/1' as const;

export type ReplicationEngine = 'postgres' | 'sqlite';

export type FailoverSeverity = 'warning' | 'critical';

export type FencingMethod = 'stonith' | 'lease-fence' | 'primary-demotion' | 'quorum-lock';

export type FailoverViolationCode =
  | 'INVALID_TELEMETRY'
  | 'RPO_LAG_EXCEEDED'
  | 'WAL_LSN_GAP_EXCEEDED'
  | 'UNARCHIVED_WAL_SEGMENTS'
  | 'RTO_EXCEEDED'
  | 'SPLIT_BRAIN_DETECTED'
  | 'MISSING_FENCING_PROOF'
  | 'FENCING_EPOCH_NOT_MONOTONIC'
  | 'RESTORE_RECEIPT_MISSING'
  | 'RESTORE_NOT_OFFSITE'
  | 'RESTORE_DRILL_STALE'
  | 'RESTORE_DURATION_EXCEEDED'
  | 'RESTORE_CHECKSUM_MISMATCH'
  | 'RESTORE_ROW_COUNT_MISMATCH';

export interface FencingProof {
  readonly method: FencingMethod;
  readonly fencingToken: string;
  readonly primaryDemotedBeforePromote: boolean;
  readonly stonithOrDemotionVerified: boolean;
  readonly previousEpoch?: number;
  readonly promotedEpoch?: number;
}

export interface TableRowParity {
  readonly table: string;
  readonly expectedRows: number;
  readonly restoredRows: number;
}

export interface RestoreProofReceipt {
  readonly receiptId: string;
  readonly completedAt: string;
  readonly backupLocation: string;
  readonly offsite: boolean;
  readonly restoreDurationSeconds: number;
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly tableParity: readonly TableRowParity[];
}

export interface ReplicationFailoverInput {
  readonly clusterId: string;
  readonly engine: ReplicationEngine;
  readonly evaluatedAt: string;
  readonly replicationLagSeconds: number;
  readonly walLsnGapBytes?: number;
  readonly primaryLsn?: string;
  readonly replicaLsn?: string;
  readonly unarchivedWalSegments: number;
  readonly promoteSeconds: number;
  readonly reconnectSeconds: number;
  readonly writablePrimaryCount: number;
  readonly fencing?: FencingProof;
  readonly restoreReceipt?: RestoreProofReceipt;
}

export interface FailoverPolicy {
  /** Maximum acceptable replication lag in seconds (RPO). Default 5. */
  readonly maxRpoSeconds?: number;
  /** Maximum acceptable WAL/LSN byte gap between primary and promoted replica. Default 16_777_216 (16 MiB). */
  readonly maxWalLsnGapBytes?: number;
  /** Maximum unarchived WAL segments allowed. Default 0 (fail-closed). */
  readonly maxUnarchivedWalSegments?: number;
  /** Maximum acceptable failover duration (promote + reconnect) in seconds (RTO). Default 60. */
  readonly maxRtoSeconds?: number;
  /** Maximum age of the latest off-site restore drill receipt in days. Default 30. */
  readonly maxDrillAgeDays?: number;
  /** Maximum allowed off-site restore drill duration in seconds. Default 900. */
  readonly maxRestoreSeconds?: number;
  /** Require a valid off-site restore proof receipt. Default true. */
  readonly requireRestoreProof?: boolean;
  /** Require backup receipt to come from off-site storage. Default true. */
  readonly requireOffsiteBackup?: boolean;
  /** Maximum future clock skew tolerated on receipt timestamps in seconds. Default 300. */
  readonly maxFutureSkewSeconds?: number;
}

export interface FailoverViolation {
  readonly code: FailoverViolationCode;
  readonly severity: FailoverSeverity;
  readonly message: string;
  readonly actual?: number | string;
  readonly limit?: number | string;
}

export interface FailoverDrillMetrics {
  readonly rpoLagSeconds: number;
  readonly rtoTotalSeconds: number;
  readonly walLsnGapBytes: number | null;
  readonly unarchivedWalSegments: number;
  readonly writablePrimaryCount: number;
  readonly restoreDrillAgeDays: number | null;
  readonly restoreDurationSeconds: number | null;
  readonly tablesVerified: number;
  readonly rowsVerified: number;
}

export interface FailoverDrillChecks {
  readonly rpo: boolean;
  readonly rto: boolean;
  readonly splitBrainSafe: boolean;
  readonly restoreProof: boolean;
}

export interface FailoverDrillReport {
  readonly schema: typeof FAILOVER_DRILL_SCHEMA;
  readonly ok: boolean;
  readonly clusterId: string;
  readonly engine: ReplicationEngine;
  readonly evaluatedAt: string;
  readonly metrics: FailoverDrillMetrics;
  readonly checks: FailoverDrillChecks;
  readonly violations: readonly FailoverViolation[];
}

const PG_LSN_RE = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const MS_PER_DAY = 86_400_000;
const FENCING_METHODS: readonly FencingMethod[] = ['stonith', 'lease-fence', 'primary-demotion', 'quorum-lock'];
const ENGINES: readonly ReplicationEngine[] = ['postgres', 'sqlite'];

const DEFAULT_MAX_RPO_SECONDS = 5;
const DEFAULT_MAX_WAL_LSN_GAP_BYTES = 16_777_216;
const DEFAULT_MAX_UNARCHIVED_WAL_SEGMENTS = 0;
const DEFAULT_MAX_RTO_SECONDS = 60;
const DEFAULT_MAX_DRILL_AGE_DAYS = 30;
const DEFAULT_MAX_RESTORE_SECONDS = 900;
const DEFAULT_MAX_FUTURE_SKEW_SECONDS = 300;

/** Parse a PostgreSQL LSN (`XXXXXXXX/XXXXXXXX`) into a 64-bit unsigned byte offset, or null if malformed. */
export function parsePgLsn(lsn: string): bigint | null {
  const match = PG_LSN_RE.exec(lsn.trim());
  if (match === null) return null;
  const hiHex = match[1];
  const loHex = match[2];
  if (hiHex === undefined || loHex === undefined) return null;
  return (BigInt(`0x${hiHex}`) << 32n) | BigInt(`0x${loHex}`);
}

/** Compute `primaryLsn - replicaLsn` in bytes as `bigint`, or null if either LSN is malformed. */
export function computeLsnGapBytes(primaryLsn: string, replicaLsn: string): bigint | null {
  const primary = parsePgLsn(primaryLsn);
  const replica = parsePgLsn(replicaLsn);
  if (primary === null || replica === null) return null;
  return primary - replica;
}

/** Validate a 64-character hexadecimal SHA-256 digest. */
export function isSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(value.trim());
}

function parseStrictIsoMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!ISO_TS_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function isNonNegativeFinite(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeSafeInt(value: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function evaluateRpo(
  input: ReplicationFailoverInput,
  maxRpoSeconds: number,
  maxWalLsnGapBytes: number,
  maxUnarchivedWalSegments: number,
  violations: FailoverViolation[],
): { ok: boolean; walLsnGapBytes: number | null } {
  let rpoOk = true;
  if (!isNonNegativeFinite(input.replicationLagSeconds)) {
    rpoOk = false;
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      message: 'replicationLagSeconds must be a non-negative finite number',
      actual: String(input.replicationLagSeconds),
    });
  } else if (input.replicationLagSeconds > maxRpoSeconds) {
    rpoOk = false;
    violations.push({
      code: 'RPO_LAG_EXCEEDED',
      severity: 'critical',
      message: `replication lag ${input.replicationLagSeconds}s exceeds max RPO ${maxRpoSeconds}s`,
      actual: input.replicationLagSeconds,
      limit: maxRpoSeconds,
    });
  }

  let resolvedGap: number | null = null;
  if (input.primaryLsn !== undefined || input.replicaLsn !== undefined) {
    if (input.primaryLsn === undefined || input.replicaLsn === undefined) {
      rpoOk = false;
      violations.push({
        code: 'WAL_LSN_GAP_EXCEEDED',
        severity: 'critical',
        message: 'both primaryLsn and replicaLsn must be supplied together',
      });
    } else {
      const gap = computeLsnGapBytes(input.primaryLsn, input.replicaLsn);
      if (gap === null) {
        rpoOk = false;
        violations.push({
          code: 'WAL_LSN_GAP_EXCEEDED',
          severity: 'critical',
          message: `malformed WAL LSN pair (${input.primaryLsn}, ${input.replicaLsn})`,
          actual: `${input.primaryLsn}->${input.replicaLsn}`,
        });
      } else if (gap < 0n) {
        rpoOk = false;
        violations.push({
          code: 'WAL_LSN_GAP_EXCEEDED',
          severity: 'critical',
          message: `replica LSN (${input.replicaLsn}) is ahead of primary LSN (${input.primaryLsn})`,
          actual: gap.toString(),
          limit: maxWalLsnGapBytes,
        });
      } else {
        resolvedGap = gap > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(gap);
        if (gap > BigInt(Math.trunc(maxWalLsnGapBytes))) {
          rpoOk = false;
          violations.push({
            code: 'WAL_LSN_GAP_EXCEEDED',
            severity: 'critical',
            message: `WAL/LSN gap ${gap.toString()} bytes exceeds bound ${maxWalLsnGapBytes} bytes`,
            actual: gap.toString(),
            limit: maxWalLsnGapBytes,
          });
        }
      }
    }
  } else if (input.walLsnGapBytes !== undefined) {
    if (!isNonNegativeFinite(input.walLsnGapBytes)) {
      rpoOk = false;
      violations.push({
        code: 'INVALID_TELEMETRY',
        severity: 'critical',
        message: 'walLsnGapBytes must be a non-negative finite number',
        actual: String(input.walLsnGapBytes),
      });
    } else {
      resolvedGap = input.walLsnGapBytes;
      if (input.walLsnGapBytes > maxWalLsnGapBytes) {
        rpoOk = false;
        violations.push({
          code: 'WAL_LSN_GAP_EXCEEDED',
          severity: 'critical',
          message: `WAL/LSN gap ${input.walLsnGapBytes} bytes exceeds bound ${maxWalLsnGapBytes} bytes`,
          actual: input.walLsnGapBytes,
          limit: maxWalLsnGapBytes,
        });
      }
    }
  }

  if (!isNonNegativeSafeInt(input.unarchivedWalSegments)) {
    rpoOk = false;
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      message: 'unarchivedWalSegments must be a non-negative integer',
      actual: String(input.unarchivedWalSegments),
    });
  } else if (input.unarchivedWalSegments > maxUnarchivedWalSegments) {
    rpoOk = false;
    violations.push({
      code: 'UNARCHIVED_WAL_SEGMENTS',
      severity: 'critical',
      message: `${input.unarchivedWalSegments} unarchived WAL segment(s) exceed bound ${maxUnarchivedWalSegments}`,
      actual: input.unarchivedWalSegments,
      limit: maxUnarchivedWalSegments,
    });
  }

  return { ok: rpoOk, walLsnGapBytes: resolvedGap };
}

function evaluateRto(
  input: ReplicationFailoverInput,
  maxRtoSeconds: number,
  violations: FailoverViolation[],
): { ok: boolean; rtoTotalSeconds: number } {
  if (!isNonNegativeFinite(input.promoteSeconds) || !isNonNegativeFinite(input.reconnectSeconds)) {
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      message: 'promoteSeconds and reconnectSeconds must be non-negative finite numbers',
      actual: `${input.promoteSeconds}+${input.reconnectSeconds}`,
    });
    return { ok: false, rtoTotalSeconds: Number.NaN };
  }
  const total = input.promoteSeconds + input.reconnectSeconds;
  if (total > maxRtoSeconds) {
    violations.push({
      code: 'RTO_EXCEEDED',
      severity: 'critical',
      message: `failover RTO ${total}s (promote ${input.promoteSeconds}s + reconnect ${input.reconnectSeconds}s) exceeds max ${maxRtoSeconds}s`,
      actual: total,
      limit: maxRtoSeconds,
    });
    return { ok: false, rtoTotalSeconds: total };
  }
  return { ok: true, rtoTotalSeconds: total };
}

function evaluateSplitBrainAndFencing(
  input: ReplicationFailoverInput,
  violations: FailoverViolation[],
): boolean {
  let safe = true;
  if (!isNonNegativeSafeInt(input.writablePrimaryCount) || input.writablePrimaryCount !== 1) {
    safe = false;
    violations.push({
      code: 'SPLIT_BRAIN_DETECTED',
      severity: 'critical',
      message: `expected exactly 1 writable primary after failover, observed ${input.writablePrimaryCount}`,
      actual: input.writablePrimaryCount,
      limit: 1,
    });
  }

  const fencing = input.fencing;
  if (fencing === undefined) {
    safe = false;
    violations.push({
      code: 'MISSING_FENCING_PROOF',
      severity: 'critical',
      message: 'fencing proof (STONITH, lease-fence, quorum-lock, or primary demotion) is required before promotion',
    });
    return safe;
  }

  if (fencing.fencingToken.trim() === '') {
    safe = false;
    violations.push({
      code: 'MISSING_FENCING_PROOF',
      severity: 'critical',
      message: 'fencingToken must be a non-empty string',
    });
  }
  if (!fencing.primaryDemotedBeforePromote) {
    safe = false;
    violations.push({
      code: 'MISSING_FENCING_PROOF',
      severity: 'critical',
      message: 'primary demotion must complete before replica promotion',
    });
  }
  if (!fencing.stonithOrDemotionVerified) {
    safe = false;
    violations.push({
      code: 'MISSING_FENCING_PROOF',
      severity: 'critical',
      message: `fencing method ${fencing.method} was not verified before promotion`,
    });
  }
  if (fencing.previousEpoch !== undefined || fencing.promotedEpoch !== undefined) {
    if (
      fencing.previousEpoch === undefined
      || fencing.promotedEpoch === undefined
      || !isNonNegativeSafeInt(fencing.previousEpoch)
      || !isNonNegativeSafeInt(fencing.promotedEpoch)
      || fencing.promotedEpoch <= fencing.previousEpoch
    ) {
      safe = false;
      violations.push({
        code: 'FENCING_EPOCH_NOT_MONOTONIC',
        severity: 'critical',
        message: `promotedEpoch (${String(fencing.promotedEpoch)}) must strictly exceed previousEpoch (${String(fencing.previousEpoch)})`,
        actual: String(fencing.promotedEpoch),
        limit: `>${String(fencing.previousEpoch)}`,
      });
    }
  }
  return safe;
}

function evaluateRestoreProof(
  receipt: RestoreProofReceipt | undefined,
  evaluatedAtMs: number | null,
  policy: {
    requireRestoreProof: boolean;
    requireOffsiteBackup: boolean;
    maxDrillAgeDays: number;
    maxRestoreSeconds: number;
    maxFutureSkewSeconds: number;
  },
  violations: FailoverViolation[],
): { ok: boolean; ageDays: number | null; durationSeconds: number | null; tablesVerified: number; rowsVerified: number } {
  if (receipt === undefined) {
    if (policy.requireRestoreProof) {
      violations.push({
        code: 'RESTORE_RECEIPT_MISSING',
        severity: 'critical',
        message: 'off-site timed restore proof receipt is required',
      });
      return { ok: false, ageDays: null, durationSeconds: null, tablesVerified: 0, rowsVerified: 0 };
    }
    return { ok: true, ageDays: null, durationSeconds: null, tablesVerified: 0, rowsVerified: 0 };
  }

  let proofOk = true;
  if (receipt.receiptId.trim() === '' || receipt.backupLocation.trim() === '') {
    proofOk = false;
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      message: 'restore receipt must include non-empty receiptId and backupLocation',
    });
  }

  if (policy.requireOffsiteBackup && !receipt.offsite) {
    proofOk = false;
    violations.push({
      code: 'RESTORE_NOT_OFFSITE',
      severity: 'critical',
      message: `restore backup location "${receipt.backupLocation}" is not off-site`,
      actual: 'local',
      limit: 'offsite',
    });
  }

  const completedMs = parseStrictIsoMs(receipt.completedAt);
  let ageDays: number | null = null;
  if (completedMs === null || evaluatedAtMs === null) {
    proofOk = false;
    violations.push({
      code: 'RESTORE_DRILL_STALE',
      severity: 'critical',
      message: 'restore receipt completedAt and evaluatedAt must be valid ISO-8601 timestamps',
      actual: receipt.completedAt,
    });
  } else {
    const deltaMs = evaluatedAtMs - completedMs;
    if (deltaMs < -policy.maxFutureSkewSeconds * 1000) {
      proofOk = false;
      violations.push({
        code: 'RESTORE_DRILL_STALE',
        severity: 'critical',
        message: `restore receipt completedAt (${receipt.completedAt}) is in the future beyond ${policy.maxFutureSkewSeconds}s skew`,
        actual: receipt.completedAt,
      });
    } else {
      ageDays = Math.max(0, deltaMs / MS_PER_DAY);
      if (ageDays > policy.maxDrillAgeDays) {
        proofOk = false;
        violations.push({
          code: 'RESTORE_DRILL_STALE',
          severity: 'critical',
          message: `restore drill receipt is ${ageDays.toFixed(1)} days old, exceeding max ${policy.maxDrillAgeDays} days`,
          actual: Number(ageDays.toFixed(3)),
          limit: policy.maxDrillAgeDays,
        });
      }
    }
  }

  const duration = receipt.restoreDurationSeconds;
  if (!Number.isFinite(duration) || duration <= 0) {
    proofOk = false;
    violations.push({
      code: 'RESTORE_DURATION_EXCEEDED',
      severity: 'critical',
      message: 'restoreDurationSeconds must be a positive finite number (timed restore proof required)',
      actual: String(duration),
      limit: `>0 and <=${policy.maxRestoreSeconds}`,
    });
  } else if (duration > policy.maxRestoreSeconds) {
    proofOk = false;
    violations.push({
      code: 'RESTORE_DURATION_EXCEEDED',
      severity: 'critical',
      message: `restore drill took ${duration}s, exceeding max ${policy.maxRestoreSeconds}s`,
      actual: duration,
      limit: policy.maxRestoreSeconds,
    });
  }

  const expectedHex = receipt.expectedSha256.trim().toLowerCase();
  const actualHex = receipt.actualSha256.trim().toLowerCase();
  if (!isSha256Hex(expectedHex) || !isSha256Hex(actualHex) || expectedHex !== actualHex) {
    proofOk = false;
    violations.push({
      code: 'RESTORE_CHECKSUM_MISMATCH',
      severity: 'critical',
      message: 'restore receipt SHA-256 checksum is invalid or does not match expected backup digest',
      actual: actualHex,
      limit: expectedHex,
    });
  }

  if (receipt.tableParity.length === 0) {
    proofOk = false;
    violations.push({
      code: 'RESTORE_ROW_COUNT_MISMATCH',
      severity: 'critical',
      message: 'restore receipt must verify row-count parity for at least one table',
      actual: 0,
      limit: '>=1',
    });
  }

  let rowsVerified = 0;
  for (const entry of receipt.tableParity) {
    if (
      entry.table.trim() === ''
      || !isNonNegativeSafeInt(entry.expectedRows)
      || !isNonNegativeSafeInt(entry.restoredRows)
    ) {
      proofOk = false;
      violations.push({
        code: 'RESTORE_ROW_COUNT_MISMATCH',
        severity: 'critical',
        message: `invalid table row parity entry for "${entry.table}"`,
        actual: `${entry.restoredRows}`,
        limit: `${entry.expectedRows}`,
      });
      continue;
    }
    if (entry.expectedRows !== entry.restoredRows) {
      proofOk = false;
      violations.push({
        code: 'RESTORE_ROW_COUNT_MISMATCH',
        severity: 'critical',
        message: `table "${entry.table}" restored ${entry.restoredRows} rows, expected ${entry.expectedRows}`,
        actual: entry.restoredRows,
        limit: entry.expectedRows,
      });
      continue;
    }
    rowsVerified += entry.restoredRows;
  }

  return {
    ok: proofOk,
    ageDays,
    durationSeconds: Number.isFinite(duration) ? duration : null,
    tablesVerified: receipt.tableParity.length,
    rowsVerified,
  };
}

/** Evaluate Postgres/SQLite replication failover drill telemetry and off-site restore proof receipts. */
export function evaluateFailoverDrill(
  input: ReplicationFailoverInput,
  policy: FailoverPolicy = {},
): FailoverDrillReport {
  const maxRpoSeconds = policy.maxRpoSeconds ?? DEFAULT_MAX_RPO_SECONDS;
  const maxWalLsnGapBytes = policy.maxWalLsnGapBytes ?? DEFAULT_MAX_WAL_LSN_GAP_BYTES;
  const maxUnarchivedWalSegments = policy.maxUnarchivedWalSegments ?? DEFAULT_MAX_UNARCHIVED_WAL_SEGMENTS;
  const maxRtoSeconds = policy.maxRtoSeconds ?? DEFAULT_MAX_RTO_SECONDS;
  const maxDrillAgeDays = policy.maxDrillAgeDays ?? DEFAULT_MAX_DRILL_AGE_DAYS;
  const maxRestoreSeconds = policy.maxRestoreSeconds ?? DEFAULT_MAX_RESTORE_SECONDS;
  const requireRestoreProof = policy.requireRestoreProof ?? true;
  const requireOffsiteBackup = policy.requireOffsiteBackup ?? true;
  const maxFutureSkewSeconds = policy.maxFutureSkewSeconds ?? DEFAULT_MAX_FUTURE_SKEW_SECONDS;

  const violations: FailoverViolation[] = [];
  if (input.clusterId.trim() === '') {
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      message: 'clusterId must be a non-empty string',
    });
  }
  const evaluatedAtMs = parseStrictIsoMs(input.evaluatedAt);
  if (evaluatedAtMs === null) {
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      message: `evaluatedAt "${input.evaluatedAt}" is not a valid ISO-8601 timestamp`,
      actual: input.evaluatedAt,
    });
  }

  const rpo = evaluateRpo(input, maxRpoSeconds, maxWalLsnGapBytes, maxUnarchivedWalSegments, violations);
  const rto = evaluateRto(input, maxRtoSeconds, violations);
  const splitBrainSafe = evaluateSplitBrainAndFencing(input, violations);
  const restore = evaluateRestoreProof(
    input.restoreReceipt,
    evaluatedAtMs,
    { requireRestoreProof, requireOffsiteBackup, maxDrillAgeDays, maxRestoreSeconds, maxFutureSkewSeconds },
    violations,
  );

  return {
    schema: FAILOVER_DRILL_SCHEMA,
    ok: violations.length === 0,
    clusterId: input.clusterId,
    engine: input.engine,
    evaluatedAt: input.evaluatedAt,
    metrics: {
      rpoLagSeconds: input.replicationLagSeconds,
      rtoTotalSeconds: rto.rtoTotalSeconds,
      walLsnGapBytes: rpo.walLsnGapBytes,
      unarchivedWalSegments: input.unarchivedWalSegments,
      writablePrimaryCount: input.writablePrimaryCount,
      restoreDrillAgeDays: restore.ageDays,
      restoreDurationSeconds: restore.durationSeconds,
      tablesVerified: restore.tablesVerified,
      rowsVerified: restore.rowsVerified,
    },
    checks: {
      rpo: rpo.ok,
      rto: rto.ok,
      splitBrainSafe,
      restoreProof: restore.ok,
    },
    violations,
  };
}

function parseFencing(raw: unknown): Parsed<FencingProof> {
  if (!isRecord(raw)) return err('fencing must be an object');
  const method = raw['method'];
  if (typeof method !== 'string' || !FENCING_METHODS.includes(method as FencingMethod)) {
    return err(`fencing.method must be one of ${FENCING_METHODS.join(', ')}`);
  }
  const token = raw['fencingToken'];
  const demoted = raw['primaryDemotedBeforePromote'];
  const verified = raw['stonithOrDemotionVerified'];
  if (typeof token !== 'string' || typeof demoted !== 'boolean' || typeof verified !== 'boolean') {
    return err('fencing requires fencingToken (string), primaryDemotedBeforePromote (boolean), stonithOrDemotionVerified (boolean)');
  }
  const prevEpoch = raw['previousEpoch'];
  const promEpoch = raw['promotedEpoch'];
  if (prevEpoch !== undefined && typeof prevEpoch !== 'number') return err('fencing.previousEpoch must be a number');
  if (promEpoch !== undefined && typeof promEpoch !== 'number') return err('fencing.promotedEpoch must be a number');
  return ok({
    method: method as FencingMethod,
    fencingToken: token,
    primaryDemotedBeforePromote: demoted,
    stonithOrDemotionVerified: verified,
    ...(prevEpoch !== undefined ? { previousEpoch: prevEpoch } : {}),
    ...(promEpoch !== undefined ? { promotedEpoch: promEpoch } : {}),
  });
}

function parseRestoreReceipt(raw: unknown): Parsed<RestoreProofReceipt> {
  if (!isRecord(raw)) return err('restoreReceipt must be an object');
  const receiptId = raw['receiptId'];
  const completedAt = raw['completedAt'];
  const backupLocation = raw['backupLocation'];
  const offsite = raw['offsite'];
  const duration = raw['restoreDurationSeconds'];
  const expectedSha256 = raw['expectedSha256'];
  const actualSha256 = raw['actualSha256'];
  const parityRaw = raw['tableParity'];
  if (
    typeof receiptId !== 'string'
    || typeof completedAt !== 'string'
    || typeof backupLocation !== 'string'
    || typeof offsite !== 'boolean'
    || typeof duration !== 'number'
    || typeof expectedSha256 !== 'string'
    || typeof actualSha256 !== 'string'
    || !Array.isArray(parityRaw)
  ) {
    return err('restoreReceipt is missing required typed fields');
  }
  const tableParity: TableRowParity[] = [];
  for (const item of parityRaw) {
    if (
      !isRecord(item)
      || typeof item['table'] !== 'string'
      || typeof item['expectedRows'] !== 'number'
      || typeof item['restoredRows'] !== 'number'
    ) {
      return err('restoreReceipt.tableParity entries must have table (string), expectedRows (number), restoredRows (number)');
    }
    tableParity.push({
      table: item['table'],
      expectedRows: item['expectedRows'],
      restoredRows: item['restoredRows'],
    });
  }
  return ok({
    receiptId,
    completedAt,
    backupLocation,
    offsite,
    restoreDurationSeconds: duration,
    expectedSha256,
    actualSha256,
    tableParity,
  });
}

/** Parse and validate raw JSON into a `ReplicationFailoverInput`. */
export function parseFailoverDrillInput(raw: unknown): Parsed<ReplicationFailoverInput> {
  if (!isRecord(raw)) return err('failover drill input must be a JSON object');
  const clusterId = raw['clusterId'];
  const engine = raw['engine'];
  const evaluatedAt = raw['evaluatedAt'];
  const lag = raw['replicationLagSeconds'];
  const unarchived = raw['unarchivedWalSegments'];
  const promote = raw['promoteSeconds'];
  const reconnect = raw['reconnectSeconds'];
  const writable = raw['writablePrimaryCount'];

  if (typeof clusterId !== 'string') return err('clusterId must be a string');
  if (typeof engine !== 'string' || !ENGINES.includes(engine as ReplicationEngine)) {
    return err(`engine must be one of ${ENGINES.join(', ')}`);
  }
  if (typeof evaluatedAt !== 'string') return err('evaluatedAt must be an ISO-8601 string');
  if (
    typeof lag !== 'number'
    || typeof unarchived !== 'number'
    || typeof promote !== 'number'
    || typeof reconnect !== 'number'
    || typeof writable !== 'number'
  ) {
    return err('numeric telemetry fields (replicationLagSeconds, unarchivedWalSegments, promoteSeconds, reconnectSeconds, writablePrimaryCount) required');
  }

  const walGap = raw['walLsnGapBytes'];
  const primaryLsn = raw['primaryLsn'];
  const replicaLsn = raw['replicaLsn'];
  if (walGap !== undefined && typeof walGap !== 'number') return err('walLsnGapBytes must be a number');
  if (primaryLsn !== undefined && typeof primaryLsn !== 'string') return err('primaryLsn must be a string');
  if (replicaLsn !== undefined && typeof replicaLsn !== 'string') return err('replicaLsn must be a string');

  let fencing: FencingProof | undefined;
  if (raw['fencing'] !== undefined) {
    const parsedFencing = parseFencing(raw['fencing']);
    if (!parsedFencing.ok) return parsedFencing;
    fencing = parsedFencing.value;
  }

  let restoreReceipt: RestoreProofReceipt | undefined;
  if (raw['restoreReceipt'] !== undefined) {
    const parsedReceipt = parseRestoreReceipt(raw['restoreReceipt']);
    if (!parsedReceipt.ok) return parsedReceipt;
    restoreReceipt = parsedReceipt.value;
  }

  return ok({
    clusterId,
    engine: engine as ReplicationEngine,
    evaluatedAt,
    replicationLagSeconds: lag,
    ...(walGap !== undefined ? { walLsnGapBytes: walGap } : {}),
    ...(primaryLsn !== undefined ? { primaryLsn } : {}),
    ...(replicaLsn !== undefined ? { replicaLsn } : {}),
    unarchivedWalSegments: unarchived,
    promoteSeconds: promote,
    reconnectSeconds: reconnect,
    writablePrimaryCount: writable,
    ...(fencing !== undefined ? { fencing } : {}),
    ...(restoreReceipt !== undefined ? { restoreReceipt } : {}),
  });
}
