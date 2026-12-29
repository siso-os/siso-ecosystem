// Deterministic offline-first sync, outbox durability, and conflict-resolution law verifier.
// Pure: zero wall clock, zero randomness, zero I/O. Fails closed on missing idempotency keys,
// wall-clock-only LWW, non-idempotent replay, silent concurrent write drops, and unbounded outbox retries.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord, sha256 } from '../contract/contract.api.ts';

export const SYNC_OFFLINE_SCHEMA = 'siso.sync-offline/1' as const;

export type SyncConflictStrategy = 'explicit-conflict' | 'crdt-merge' | 'lww-hlc' | 'lww-wall-clock';
export type SyncMutationOperation = 'upsert' | 'patch' | 'delete' | 'increment' | 'charge';
export type SyncMutationResolution = 'applied' | 'conflict-recorded' | 'crdt-merged' | 'silently-dropped';
export type OutboxEntryStatus = 'pending' | 'retrying' | 'acked' | 'dead_letter' | 'dropped';
export type OfflineSyncSeverity = 'warning' | 'critical';
export type SyncScalar = string | number | boolean | null;

export type OfflineSyncViolationCode =
  | 'INVALID_TELEMETRY'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT'
  | 'MISSING_CAUSAL_CLOCK'
  | 'INVALID_HLC_VECTOR'
  | 'WALL_CLOCK_LWW_FORBIDDEN'
  | 'NON_INTEGER_MINOR_UNITS'
  | 'REPLAY_STATE_HASH_MISMATCH'
  | 'REPLAY_ROW_COUNT_DRIFT'
  | 'REPLAY_DUPLICATE_EFFECT'
  | 'SILENT_WRITE_DROP'
  | 'CONCURRENT_CONFLICT_UNHANDLED'
  | 'OUTBOX_TELEMETRY_MISSING'
  | 'OUTBOX_NOT_DURABLE'
  | 'OUTBOX_QUEUE_DEPTH_EXCEEDED'
  | 'OUTBOX_ENTRY_DROPPED'
  | 'DEAD_LETTER_UNALERTED'
  | 'RETRY_BOUND_EXCEEDED'
  | 'RETRY_BACKOFF_INVALID'
  | 'OUTBOX_ENTRY_STALE';

export interface HybridLogicalClock {
  readonly physicalMs: number;
  readonly logicalCounter: number;
  readonly nodeId: string;
}

export interface SyncEntityState {
  readonly version: number;
  readonly fields: Readonly<Record<string, SyncScalar>>;
  readonly balanceMinorUnits?: number;
  readonly hlc?: HybridLogicalClock;
}

export interface OfflineMutation {
  readonly mutationId: string;
  readonly clientId: string;
  readonly entityId: string;
  readonly operation: SyncMutationOperation;
  readonly idempotencyKey?: string;
  readonly baseVersion?: number;
  readonly hlc?: HybridLogicalClock;
  readonly vectorClock?: Readonly<Record<string, number>>;
  readonly wallClockOnly?: boolean;
  readonly fields?: Readonly<Record<string, SyncScalar>>;
  readonly amountMinorUnits?: number;
  readonly resolution?: SyncMutationResolution;
  readonly conflictRecordId?: string;
  readonly crdtMergeProof?: string;
}

export interface ReplayVerificationProof {
  readonly firstPassStateHash: string;
  readonly secondPassStateHash: string;
  readonly firstPassRowCount: number;
  readonly secondPassRowCount: number;
  readonly duplicateEffectsDetected: number;
  readonly duplicateChargesDetected?: number;
}

export interface OutboxQueueEntry {
  readonly entryId: string;
  readonly idempotencyKey?: string;
  readonly status: OutboxEntryStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly backoffMs?: readonly number[];
  readonly deadLetterAlerted?: boolean;
  readonly enqueuedAt?: string;
}

export interface OutboxQueueTelemetry {
  readonly durableStorage: boolean;
  readonly pendingCount: number;
  readonly entries: readonly OutboxQueueEntry[];
}

export interface OfflineSyncTraceInput {
  readonly syncId: string;
  readonly evaluatedAt: string;
  readonly conflictStrategy: SyncConflictStrategy;
  readonly initialState?: Readonly<Record<string, SyncEntityState>>;
  readonly mutations: readonly OfflineMutation[];
  readonly replayCheck?: ReplayVerificationProof;
  readonly outboxQueue?: OutboxQueueTelemetry;
}

export interface OfflineSyncPolicy {
  /** Maximum retries permitted per outbox entry. Default 10. */
  readonly maxRetriesPerEntry?: number;
  /** Maximum pending outbox queue depth before backpressure failure. Default 1000. */
  readonly maxPendingQueueDepth?: number;
  /** Minimum initial backoff delay in ms for retries (prevents tight-loop storms). Default 100. */
  readonly minInitialBackoffMs?: number;
  /** Maximum backoff delay cap in ms. Default 300_000 (5 min). */
  readonly maxBackoffMs?: number;
  /** Maximum age of pending/retrying outbox entries in seconds. Default 86_400 (24h). */
  readonly maxQueueAgeSeconds?: number;
  /** Require outboxQueue telemetry to be present. Default true. */
  readonly requireOutboxQueue?: boolean;
}

export interface OfflineSyncViolation {
  readonly code: OfflineSyncViolationCode;
  readonly severity: OfflineSyncSeverity;
  readonly message: string;
  readonly at: string;
  readonly actual?: number | string;
  readonly limit?: number | string;
}

export interface OfflineSyncChecks {
  readonly causalIdentity: boolean;
  readonly replayIdempotency: boolean;
  readonly conflictSafety: boolean;
  readonly queueDurability: boolean;
}

export interface OfflineSyncMetrics {
  readonly mutationsEvaluated: number;
  readonly uniqueIdempotencyKeys: number;
  readonly concurrentConflictsDetected: number;
  readonly simulatedFirstPassHash: string;
  readonly simulatedSecondPassHash: string;
  readonly outboxEntriesEvaluated: number;
  readonly deadLetterEntries: number;
}

export interface OfflineSyncReport {
  readonly schema: typeof SYNC_OFFLINE_SCHEMA;
  readonly ok: boolean;
  readonly syncId: string;
  readonly evaluatedAt: string;
  readonly checks: OfflineSyncChecks;
  readonly metrics: OfflineSyncMetrics;
  readonly violations: readonly OfflineSyncViolation[];
}

const DEFAULT_POLICY: Required<OfflineSyncPolicy> = {
  maxRetriesPerEntry: 10,
  maxPendingQueueDepth: 1_000,
  minInitialBackoffMs: 100,
  maxBackoffMs: 300_000,
  maxQueueAgeSeconds: 86_400,
  requireOutboxQueue: true,
};

const VALID_STRATEGIES: ReadonlySet<SyncConflictStrategy> = new Set([
  'explicit-conflict',
  'crdt-merge',
  'lww-hlc',
  'lww-wall-clock',
]);
const VALID_OPERATIONS: ReadonlySet<SyncMutationOperation> = new Set([
  'upsert',
  'patch',
  'delete',
  'increment',
  'charge',
]);
const VALID_RESOLUTIONS: ReadonlySet<SyncMutationResolution> = new Set([
  'applied',
  'conflict-recorded',
  'crdt-merged',
  'silently-dropped',
]);
const VALID_OUTBOX_STATUSES: ReadonlySet<OutboxEntryStatus> = new Set([
  'pending',
  'retrying',
  'acked',
  'dead_letter',
  'dropped',
]);

const SHA256_RE = /^[a-f0-9]{64}$/;

function parseIsoMs(raw: string): number | null {
  if (raw.trim().length === 0) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidHlc(hlc: HybridLogicalClock | undefined): boolean {
  if (hlc === undefined) return false;
  return (
    Number.isFinite(hlc.physicalMs)
    && hlc.physicalMs >= 0
    && Number.isInteger(hlc.logicalCounter)
    && hlc.logicalCounter >= 0
    && hlc.nodeId.trim().length > 0
  );
}

function isValidVectorClock(vc: Readonly<Record<string, number>> | undefined): boolean {
  if (vc === undefined) return false;
  const entries = Object.entries(vc);
  if (entries.length === 0) return false;
  return entries.every(([node, tick]) => node.trim().length > 0 && isNonNegativeInt(tick));
}

function canonicalizeScalarRecord(fields: Readonly<Record<string, SyncScalar>>): Record<string, SyncScalar> {
  const out: Record<string, SyncScalar> = {};
  for (const key of Object.keys(fields).toSorted()) {
    const val = fields[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

/** Deterministic SHA-256 hash of a normalized sync entity state map. */
export function canonicalStateHash(state: Readonly<Record<string, SyncEntityState>>): string {
  const ordered: Record<string, SyncEntityState> = {};
  for (const entityId of Object.keys(state).toSorted()) {
    const entity = state[entityId];
    if (entity === undefined) continue;
    ordered[entityId] = {
      version: entity.version,
      fields: canonicalizeScalarRecord(entity.fields),
      ...(entity.balanceMinorUnits !== undefined ? { balanceMinorUnits: entity.balanceMinorUnits } : {}),
      ...(entity.hlc !== undefined ? { hlc: entity.hlc } : {}),
    };
  }
  return sha256(JSON.stringify(ordered));
}

function mutationPayloadSignature(m: OfflineMutation): string {
  return sha256(
    JSON.stringify({
      entityId: m.entityId,
      operation: m.operation,
      fields: m.fields !== undefined ? canonicalizeScalarRecord(m.fields) : null,
      amountMinorUnits: m.amountMinorUnits ?? null,
    }),
  );
}

interface MutableEntityState {
  version: number;
  fields: Record<string, SyncScalar>;
  balanceMinorUnits: number;
  hlc?: HybridLogicalClock;
}

function cloneInitialState(initial: Readonly<Record<string, SyncEntityState>> | undefined): Map<string, MutableEntityState> {
  const map = new Map<string, MutableEntityState>();
  if (initial === undefined) return map;
  for (const [entityId, entity] of Object.entries(initial)) {
    map.set(entityId, {
      version: entity.version,
      fields: { ...entity.fields },
      balanceMinorUnits: entity.balanceMinorUnits ?? 0,
      ...(entity.hlc !== undefined ? { hlc: entity.hlc } : {}),
    });
  }
  return map;
}

function snapshotState(state: Map<string, MutableEntityState>): Record<string, SyncEntityState> {
  const out: Record<string, SyncEntityState> = {};
  for (const [entityId, entity] of state.entries()) {
    out[entityId] = {
      version: entity.version,
      fields: { ...entity.fields },
      ...(entity.balanceMinorUnits !== 0 ? { balanceMinorUnits: entity.balanceMinorUnits } : {}),
      ...(entity.hlc !== undefined ? { hlc: entity.hlc } : {}),
    };
  }
  return out;
}

function applyMutationBatch(
  state: Map<string, MutableEntityState>,
  seenKeys: Set<string>,
  mutations: readonly OfflineMutation[],
): { duplicateEffects: number } {
  let duplicateEffects = 0;
  for (const m of mutations) {
    if (m.resolution === 'conflict-recorded' || m.resolution === 'silently-dropped') continue;
    const key = m.idempotencyKey?.trim();
    if (key !== undefined && key.length > 0) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    } else if (seenKeys.has(`__pass_applied__:${m.mutationId}`)) {
      duplicateEffects += 1;
    } else {
      seenKeys.add(`__pass_applied__:${m.mutationId}`);
    }

    if (m.operation === 'delete') {
      state.delete(m.entityId);
      continue;
    }
    const existing = state.get(m.entityId) ?? {
      version: m.baseVersion ?? 0,
      fields: {},
      balanceMinorUnits: 0,
    };
    const nextFields = m.operation === 'upsert'
      ? { ...m.fields }
      : { ...existing.fields, ...m.fields };
    const delta = (m.operation === 'increment' || m.operation === 'charge') && typeof m.amountMinorUnits === 'number'
      ? m.amountMinorUnits
      : 0;
    state.set(m.entityId, {
      version: existing.version + 1,
      fields: nextFields,
      balanceMinorUnits: existing.balanceMinorUnits + delta,
      ...(m.hlc !== undefined ? { hlc: m.hlc } : existing.hlc !== undefined ? { hlc: existing.hlc } : {}),
    });
  }
  return { duplicateEffects };
}

function vectorClocksConcurrent(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): boolean {
  if (!isValidVectorClock(a) || !isValidVectorClock(b) || a === undefined || b === undefined) return false;
  const nodes = new Set([...Object.keys(a), ...Object.keys(b)]);
  let aGreater = false;
  let bGreater = false;
  for (const node of nodes) {
    const va = a[node] ?? 0;
    const vb = b[node] ?? 0;
    if (va > vb) aGreater = true;
    if (vb > va) bGreater = true;
  }
  return aGreater && bGreater;
}

function checkCausalIdentity(
  input: OfflineSyncTraceInput,
  violations: OfflineSyncViolation[],
): Set<string> {
  if (input.conflictStrategy === 'lww-wall-clock') {
    violations.push({
      code: 'WALL_CLOCK_LWW_FORBIDDEN',
      severity: 'critical',
      at: 'conflictStrategy',
      message: 'Wall-clock-only LWW without causal HLC/version tie-breaker is forbidden (clock skew silently loses writes).',
      actual: input.conflictStrategy,
    });
  }

  const keySignatures = new Map<string, string>();
  const uniqueKeys = new Set<string>();

  for (const m of input.mutations) {
    const at = `mutations.${m.mutationId}`;
    const key = m.idempotencyKey?.trim();
    if (key === undefined || key.length === 0) {
      violations.push({
        code: 'MISSING_IDEMPOTENCY_KEY',
        severity: 'critical',
        at,
        message: `Mutation "${m.mutationId}" on entity "${m.entityId}" is missing a deterministic idempotencyKey.`,
      });
    } else {
      uniqueKeys.add(key);
      const sig = mutationPayloadSignature(m);
      const priorSig = keySignatures.get(key);
      if (priorSig !== undefined && priorSig !== sig) {
        violations.push({
          code: 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT',
          severity: 'critical',
          at,
          message: `Idempotency key "${key}" was reused for conflicting mutation payloads on "${m.entityId}".`,
          actual: key,
        });
      } else {
        keySignatures.set(key, sig);
      }
    }

    if (m.wallClockOnly === true) {
      violations.push({
        code: 'WALL_CLOCK_LWW_FORBIDDEN',
        severity: 'critical',
        at,
        message: `Mutation "${m.mutationId}" relies on wall-clock-only LWW without a causal tie-breaker.`,
      });
    }

    if (m.hlc !== undefined && !isValidHlc(m.hlc)) {
      violations.push({
        code: 'INVALID_HLC_VECTOR',
        severity: 'critical',
        at,
        message: `Mutation "${m.mutationId}" has an invalid HLC vector (requires finite physicalMs >= 0, integer logicalCounter >= 0, non-empty nodeId).`,
      });
    }

    const hasBaseVersion = isNonNegativeInt(m.baseVersion);
    const hasValidHlc = isValidHlc(m.hlc);
    const hasValidVc = isValidVectorClock(m.vectorClock);
    if (!hasBaseVersion && !hasValidHlc && !hasValidVc) {
      violations.push({
        code: 'MISSING_CAUSAL_CLOCK',
        severity: 'critical',
        at,
        message: `Mutation "${m.mutationId}" carries neither a causal baseVersion nor a valid HLC/vectorClock.`,
      });
    }
    if (input.conflictStrategy === 'lww-hlc' && !hasValidHlc) {
      violations.push({
        code: 'WALL_CLOCK_LWW_FORBIDDEN',
        severity: 'critical',
        at,
        message: `Mutation "${m.mutationId}" uses lww-hlc strategy without a valid HLC nodeId causal tie-breaker.`,
      });
    }

    if ((m.operation === 'charge' || m.operation === 'increment')
      && (m.amountMinorUnits === undefined || !Number.isInteger(m.amountMinorUnits))) {
      violations.push({
        code: 'NON_INTEGER_MINOR_UNITS',
        severity: 'critical',
        at,
        message: `Mutation "${m.mutationId}" (${m.operation}) must provide integer amountMinorUnits.`,
      });
    }
  }

  return uniqueKeys;
}

function checkConcurrentConflicts(
  input: OfflineSyncTraceInput,
  violations: OfflineSyncViolation[],
): number {
  for (const m of input.mutations) {
    if (m.resolution === 'silently-dropped') {
      violations.push({
        code: 'SILENT_WRITE_DROP',
        severity: 'critical',
        at: `mutations.${m.mutationId}`,
        message: `Offline write "${m.mutationId}" on entity "${m.entityId}" was silently dropped instead of recording a conflict or CRDT merge.`,
      });
    }
  }

  const byEntity = new Map<string, OfflineMutation[]>();
  for (const m of input.mutations) {
    const list = byEntity.get(m.entityId) ?? [];
    list.push(m);
    byEntity.set(m.entityId, list);
  }

  let conflictsDetected = 0;
  for (const [entityId, list] of byEntity.entries()) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (b === undefined) continue;
        if (a.clientId === b.clientId) continue;
        const keyA = a.idempotencyKey?.trim();
        const keyB = b.idempotencyKey?.trim();
        if (keyA !== undefined && keyA.length > 0 && keyA === keyB) continue;

        const sameBaseVersion = isNonNegativeInt(a.baseVersion) && a.baseVersion === b.baseVersion;
        const concurrentVc = vectorClocksConcurrent(a.vectorClock, b.vectorClock);
        if (!sameBaseVersion && !concurrentVc) continue;

        conflictsDetected += 1;
        const aExplicit = a.resolution === 'conflict-recorded' && isNonEmptyString(a.conflictRecordId);
        const bExplicit = b.resolution === 'conflict-recorded' && isNonEmptyString(b.conflictRecordId);
        const bothCrdt = a.resolution === 'crdt-merged'
          && b.resolution === 'crdt-merged'
          && isNonEmptyString(a.crdtMergeProof)
          && isNonEmptyString(b.crdtMergeProof);
        const bCrdt = b.resolution === 'crdt-merged' && isNonEmptyString(b.crdtMergeProof);

        if (!aExplicit && !bExplicit && !bothCrdt && !bCrdt) {
          violations.push({
            code: 'CONCURRENT_CONFLICT_UNHANDLED',
            severity: 'critical',
            at: `entity.${entityId}`,
            message:
              `Concurrent offline edits by "${a.clientId}" (${a.mutationId}) and "${b.clientId}" (${b.mutationId}) `
              + `from same causal base on "${entityId}" lack an explicit conflictRecordId or crdtMergeProof.`,
          });
        }
      }
    }
  }
  return conflictsDetected;
}

function checkReplayIdempotency(
  input: OfflineSyncTraceInput,
  violations: OfflineSyncViolation[],
): { firstHash: string; secondHash: string } {
  const simState = cloneInitialState(input.initialState);
  const seenKeys = new Set<string>();
  applyMutationBatch(simState, seenKeys, input.mutations);
  const firstHash = canonicalStateHash(snapshotState(simState));
  const replayResult = applyMutationBatch(simState, seenKeys, input.mutations);
  const secondHash = canonicalStateHash(snapshotState(simState));

  if (firstHash !== secondHash || replayResult.duplicateEffects > 0) {
    violations.push({
      code: 'REPLAY_DUPLICATE_EFFECT',
      severity: 'critical',
      at: 'replay.simulation',
      message:
        `Replaying the outbox batch produced ${replayResult.duplicateEffects} duplicate effect(s) `
        + `and state hash drift (${firstHash.slice(0, 12)} -> ${secondHash.slice(0, 12)}).`,
      actual: replayResult.duplicateEffects,
      limit: 0,
    });
  }

  const proof = input.replayCheck;
  if (proof !== undefined) {
    const firstValid = SHA256_RE.test(proof.firstPassStateHash.toLowerCase());
    const secondValid = SHA256_RE.test(proof.secondPassStateHash.toLowerCase());
    if (!firstValid || !secondValid || proof.firstPassStateHash.toLowerCase() !== proof.secondPassStateHash.toLowerCase()) {
      violations.push({
        code: 'REPLAY_STATE_HASH_MISMATCH',
        severity: 'critical',
        at: 'replayCheck.stateHash',
        message: 'Observed replay state hashes are invalid or differ between first and second delivery passes.',
        actual: proof.secondPassStateHash,
        limit: proof.firstPassStateHash,
      });
    }
    if (proof.firstPassRowCount !== proof.secondPassRowCount) {
      violations.push({
        code: 'REPLAY_ROW_COUNT_DRIFT',
        severity: 'critical',
        at: 'replayCheck.rowCount',
        message: `Replay changed row count from ${proof.firstPassRowCount} to ${proof.secondPassRowCount}.`,
        actual: proof.secondPassRowCount,
        limit: proof.firstPassRowCount,
      });
    }
    const dupTotal = proof.duplicateEffectsDetected + (proof.duplicateChargesDetected ?? 0);
    if (dupTotal > 0) {
      violations.push({
        code: 'REPLAY_DUPLICATE_EFFECT',
        severity: 'critical',
        at: 'replayCheck.duplicateEffects',
        message: `Observed replay produced ${dupTotal} duplicate row/charge effect(s).`,
        actual: dupTotal,
        limit: 0,
      });
    }
  }

  return { firstHash, secondHash };
}

function checkOutboxQueue(
  input: OfflineSyncTraceInput,
  evaluatedAtMs: number | null,
  policy: Required<OfflineSyncPolicy>,
  violations: OfflineSyncViolation[],
): { evaluated: number; deadLetters: number } {
  const queue = input.outboxQueue;
  if (queue === undefined) {
    if (policy.requireOutboxQueue) {
      violations.push({
        code: 'OUTBOX_TELEMETRY_MISSING',
        severity: 'critical',
        at: 'outboxQueue',
        message: 'Offline outbox queue durability and retry telemetry is required and missing.',
      });
    }
    return { evaluated: 0, deadLetters: 0 };
  }

  if (!queue.durableStorage) {
    violations.push({
      code: 'OUTBOX_NOT_DURABLE',
      severity: 'critical',
      at: 'outboxQueue.durableStorage',
      message: 'Offline outbox is not backed by durable storage (in-memory queues lose mutations on crash/reload).',
    });
  }

  if (queue.pendingCount > policy.maxPendingQueueDepth) {
    violations.push({
      code: 'OUTBOX_QUEUE_DEPTH_EXCEEDED',
      severity: 'critical',
      at: 'outboxQueue.pendingCount',
      message: `Pending outbox queue depth ${queue.pendingCount} exceeds cap ${policy.maxPendingQueueDepth}.`,
      actual: queue.pendingCount,
      limit: policy.maxPendingQueueDepth,
    });
  }

  let deadLetters = 0;
  for (const entry of queue.entries) {
    const at = `outboxQueue.entries.${entry.entryId}`;
    if (entry.status === 'dropped') {
      violations.push({
        code: 'OUTBOX_ENTRY_DROPPED',
        severity: 'critical',
        at,
        message: `Outbox entry "${entry.entryId}" was dropped without dead-letter capture or operator alert.`,
      });
    }

    if (entry.status === 'dead_letter') {
      deadLetters += 1;
      if (entry.deadLetterAlerted !== true) {
        violations.push({
          code: 'DEAD_LETTER_UNALERTED',
          severity: 'critical',
          at,
          message: `Dead-letter outbox entry "${entry.entryId}" has no operator alert receipt (deadLetterAlerted !== true).`,
        });
      }
    }

    if (entry.maxAttempts <= 0 || entry.maxAttempts > policy.maxRetriesPerEntry || entry.attempts > policy.maxRetriesPerEntry) {
      violations.push({
        code: 'RETRY_BOUND_EXCEEDED',
        severity: 'critical',
        at,
        message:
          `Outbox entry "${entry.entryId}" retries (attempts=${entry.attempts}, maxAttempts=${entry.maxAttempts}) `
          + `violate bounded retry cap 1..${policy.maxRetriesPerEntry}.`,
        actual: Math.max(entry.attempts, entry.maxAttempts),
        limit: policy.maxRetriesPerEntry,
      });
    }

    if (entry.attempts > 1) {
      const schedule = entry.backoffMs;
      if (schedule === undefined || schedule.length === 0) {
        violations.push({
          code: 'RETRY_BACKOFF_INVALID',
          severity: 'critical',
          at,
          message: `Retried outbox entry "${entry.entryId}" (${entry.attempts} attempts) is missing backoffMs delay schedule.`,
        });
      } else {
        let backoffBad = false;
        for (let i = 0; i < schedule.length; i++) {
          const delay = schedule[i];
          if (delay === undefined || !Number.isFinite(delay) || delay < policy.minInitialBackoffMs || delay > policy.maxBackoffMs) {
            backoffBad = true;
            break;
          }
          if (i > 0) {
            const prev = schedule[i - 1] ?? 0;
            if (delay < prev || (delay === prev && delay < policy.maxBackoffMs)) {
              backoffBad = true;
              break;
            }
          }
        }
        if (backoffBad) {
          violations.push({
            code: 'RETRY_BACKOFF_INVALID',
            severity: 'critical',
            at,
            message:
              `Outbox entry "${entry.entryId}" backoff schedule [${schedule.join(', ')}] must increase within `
              + `[${policy.minInitialBackoffMs}ms, ${policy.maxBackoffMs}ms] to prevent retry storms.`,
          });
        }
      }
    }

    if ((entry.status === 'pending' || entry.status === 'retrying') && entry.enqueuedAt !== undefined && evaluatedAtMs !== null) {
      const enqueuedMs = parseIsoMs(entry.enqueuedAt);
      if (enqueuedMs === null) {
        violations.push({
          code: 'INVALID_TELEMETRY',
          severity: 'critical',
          at,
          message: `Outbox entry "${entry.entryId}" has invalid enqueuedAt timestamp "${entry.enqueuedAt}".`,
        });
      } else {
        const ageSec = (evaluatedAtMs - enqueuedMs) / 1000;
        if (ageSec > policy.maxQueueAgeSeconds) {
          violations.push({
            code: 'OUTBOX_ENTRY_STALE',
            severity: 'critical',
            at,
            message: `Outbox entry "${entry.entryId}" has been stuck for ${Math.round(ageSec)}s (limit ${policy.maxQueueAgeSeconds}s).`,
            actual: Math.round(ageSec),
            limit: policy.maxQueueAgeSeconds,
          });
        }
      }
    }
  }

  return { evaluated: queue.entries.length, deadLetters };
}

/** Pure deterministic verifier for offline-first sync, replay idempotency, conflict safety, and outbox durability. */
export function evaluateOfflineSyncTrace(
  input: OfflineSyncTraceInput,
  policyOverrides: OfflineSyncPolicy = {},
): OfflineSyncReport {
  const policy: Required<OfflineSyncPolicy> = {
    maxRetriesPerEntry: policyOverrides.maxRetriesPerEntry ?? DEFAULT_POLICY.maxRetriesPerEntry,
    maxPendingQueueDepth: policyOverrides.maxPendingQueueDepth ?? DEFAULT_POLICY.maxPendingQueueDepth,
    minInitialBackoffMs: policyOverrides.minInitialBackoffMs ?? DEFAULT_POLICY.minInitialBackoffMs,
    maxBackoffMs: policyOverrides.maxBackoffMs ?? DEFAULT_POLICY.maxBackoffMs,
    maxQueueAgeSeconds: policyOverrides.maxQueueAgeSeconds ?? DEFAULT_POLICY.maxQueueAgeSeconds,
    requireOutboxQueue: policyOverrides.requireOutboxQueue ?? DEFAULT_POLICY.requireOutboxQueue,
  };

  const violations: OfflineSyncViolation[] = [];
  const evaluatedAtMs = parseIsoMs(input.evaluatedAt);
  if (evaluatedAtMs === null) {
    violations.push({
      code: 'INVALID_TELEMETRY',
      severity: 'critical',
      at: 'evaluatedAt',
      message: `Invalid evaluatedAt ISO timestamp "${input.evaluatedAt}".`,
    });
  }

  const uniqueKeys = checkCausalIdentity(input, violations);
  const { firstHash, secondHash } = checkReplayIdempotency(input, violations);
  const concurrentConflictsDetected = checkConcurrentConflicts(input, violations);
  const outboxStats = checkOutboxQueue(input, evaluatedAtMs, policy, violations);

  const causalCodes: ReadonlySet<OfflineSyncViolationCode> = new Set([
    'MISSING_IDEMPOTENCY_KEY',
    'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT',
    'MISSING_CAUSAL_CLOCK',
    'INVALID_HLC_VECTOR',
    'WALL_CLOCK_LWW_FORBIDDEN',
    'NON_INTEGER_MINOR_UNITS',
  ]);
  const replayCodes: ReadonlySet<OfflineSyncViolationCode> = new Set([
    'REPLAY_STATE_HASH_MISMATCH',
    'REPLAY_ROW_COUNT_DRIFT',
    'REPLAY_DUPLICATE_EFFECT',
  ]);
  const conflictCodes: ReadonlySet<OfflineSyncViolationCode> = new Set([
    'SILENT_WRITE_DROP',
    'CONCURRENT_CONFLICT_UNHANDLED',
  ]);
  const queueCodes: ReadonlySet<OfflineSyncViolationCode> = new Set([
    'OUTBOX_TELEMETRY_MISSING',
    'OUTBOX_NOT_DURABLE',
    'OUTBOX_QUEUE_DEPTH_EXCEEDED',
    'OUTBOX_ENTRY_DROPPED',
    'DEAD_LETTER_UNALERTED',
    'RETRY_BOUND_EXCEEDED',
    'RETRY_BACKOFF_INVALID',
    'OUTBOX_ENTRY_STALE',
  ]);

  const checks: OfflineSyncChecks = {
    causalIdentity: !violations.some((v) => causalCodes.has(v.code)),
    replayIdempotency: !violations.some((v) => replayCodes.has(v.code)),
    conflictSafety: !violations.some((v) => conflictCodes.has(v.code)),
    queueDurability: !violations.some((v) => queueCodes.has(v.code)),
  };

  return {
    schema: SYNC_OFFLINE_SCHEMA,
    ok: violations.length === 0,
    syncId: input.syncId,
    evaluatedAt: input.evaluatedAt,
    checks,
    metrics: {
      mutationsEvaluated: input.mutations.length,
      uniqueIdempotencyKeys: uniqueKeys.size,
      concurrentConflictsDetected,
      simulatedFirstPassHash: firstHash,
      simulatedSecondPassHash: secondHash,
      outboxEntriesEvaluated: outboxStats.evaluated,
      deadLetterEntries: outboxStats.deadLetters,
    },
    violations,
  };
}

function parseHlc(raw: unknown, at: string): Parsed<HybridLogicalClock> {
  if (!isRecord(raw)) return err(`${at}: must be an object`);
  const physicalMs = raw['physicalMs'];
  const logicalCounter = raw['logicalCounter'];
  const nodeId = raw['nodeId'];
  if (typeof physicalMs !== 'number' || !Number.isFinite(physicalMs)) return err(`${at}.physicalMs: must be a finite number`);
  if (typeof logicalCounter !== 'number' || !Number.isFinite(logicalCounter)) return err(`${at}.logicalCounter: must be a finite number`);
  if (typeof nodeId !== 'string') return err(`${at}.nodeId: must be a string`);
  return ok({ physicalMs, logicalCounter, nodeId });
}

function parseScalarRecord(raw: unknown, at: string): Parsed<Record<string, SyncScalar>> {
  if (!isRecord(raw)) return err(`${at}: must be an object`);
  const out: Record<string, SyncScalar> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else {
      return err(`${at}.${k}: must be string, number, boolean, or null`);
    }
  }
  return ok(out);
}

function parseVectorClock(raw: unknown, at: string): Parsed<Record<string, number>> {
  if (!isRecord(raw)) return err(`${at}: must be an object`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return err(`${at}.${k}: must be a finite number`);
    out[k] = v;
  }
  return ok(out);
}

/** Validate untrusted JSON into a typed OfflineSyncTraceInput without throwing. */
export function parseOfflineSyncTraceInput(raw: unknown): Parsed<OfflineSyncTraceInput> {
  if (!isRecord(raw)) return err('root must be an object');
  if (!isNonEmptyString(raw['syncId'])) return err('syncId must be a non-empty string');
  if (!isNonEmptyString(raw['evaluatedAt'])) return err('evaluatedAt must be an ISO timestamp string');
  const strategy = raw['conflictStrategy'];
  if (typeof strategy !== 'string' || !VALID_STRATEGIES.has(strategy as SyncConflictStrategy)) {
    return err('conflictStrategy must be explicit-conflict, crdt-merge, lww-hlc, or lww-wall-clock');
  }

  let initialState: Record<string, SyncEntityState> | undefined;
  if (raw['initialState'] !== undefined) {
    if (!isRecord(raw['initialState'])) return err('initialState must be an object');
    initialState = {};
    for (const [entityId, entityRaw] of Object.entries(raw['initialState'])) {
      if (!isRecord(entityRaw)) return err(`initialState.${entityId}: must be an object`);
      if (!isNonNegativeInt(entityRaw['version'])) return err(`initialState.${entityId}.version: must be a non-negative integer`);
      const fields = parseScalarRecord(entityRaw['fields'], `initialState.${entityId}.fields`);
      if (!fields.ok) return fields;
      let hlc: HybridLogicalClock | undefined;
      if (entityRaw['hlc'] !== undefined) {
        const parsedHlc = parseHlc(entityRaw['hlc'], `initialState.${entityId}.hlc`);
        if (!parsedHlc.ok) return parsedHlc;
        hlc = parsedHlc.value;
      }
      const bal = entityRaw['balanceMinorUnits'];
      if (bal !== undefined && (typeof bal !== 'number' || !Number.isInteger(bal))) {
        return err(`initialState.${entityId}.balanceMinorUnits: must be an integer`);
      }
      initialState[entityId] = {
        version: entityRaw['version'],
        fields: fields.value,
        ...(bal !== undefined ? { balanceMinorUnits: bal } : {}),
        ...(hlc !== undefined ? { hlc } : {}),
      };
    }
  }

  if (!Array.isArray(raw['mutations'])) return err('mutations must be an array');
  const mutations: OfflineMutation[] = [];
  for (let i = 0; i < raw['mutations'].length; i++) {
    const item = raw['mutations'][i];
    const at = `mutations[${i}]`;
    if (!isRecord(item)) return err(`${at}: must be an object`);
    if (!isNonEmptyString(item['mutationId'])) return err(`${at}.mutationId: must be a non-empty string`);
    if (!isNonEmptyString(item['clientId'])) return err(`${at}.clientId: must be a non-empty string`);
    if (!isNonEmptyString(item['entityId'])) return err(`${at}.entityId: must be a non-empty string`);
    const op = item['operation'];
    if (typeof op !== 'string' || !VALID_OPERATIONS.has(op as SyncMutationOperation)) {
      return err(`${at}.operation: must be upsert, patch, delete, increment, or charge`);
    }
    const idempotencyKey = item['idempotencyKey'];
    if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') return err(`${at}.idempotencyKey: must be a string`);
    const baseVersion = item['baseVersion'];
    if (baseVersion !== undefined && typeof baseVersion !== 'number') return err(`${at}.baseVersion: must be a number`);
    let hlc: HybridLogicalClock | undefined;
    if (item['hlc'] !== undefined) {
      const parsedHlc = parseHlc(item['hlc'], `${at}.hlc`);
      if (!parsedHlc.ok) return parsedHlc;
      hlc = parsedHlc.value;
    }
    let vectorClock: Record<string, number> | undefined;
    if (item['vectorClock'] !== undefined) {
      const parsedVc = parseVectorClock(item['vectorClock'], `${at}.vectorClock`);
      if (!parsedVc.ok) return parsedVc;
      vectorClock = parsedVc.value;
    }
    const wallClockOnly = item['wallClockOnly'];
    if (wallClockOnly !== undefined && typeof wallClockOnly !== 'boolean') return err(`${at}.wallClockOnly: must be a boolean`);
    let fields: Record<string, SyncScalar> | undefined;
    if (item['fields'] !== undefined) {
      const parsedFields = parseScalarRecord(item['fields'], `${at}.fields`);
      if (!parsedFields.ok) return parsedFields;
      fields = parsedFields.value;
    }
    const amountMinorUnits = item['amountMinorUnits'];
    if (amountMinorUnits !== undefined && typeof amountMinorUnits !== 'number') return err(`${at}.amountMinorUnits: must be a number`);
    const resolution = item['resolution'];
    if (resolution !== undefined && (typeof resolution !== 'string' || !VALID_RESOLUTIONS.has(resolution as SyncMutationResolution))) {
      return err(`${at}.resolution: must be applied, conflict-recorded, crdt-merged, or silently-dropped`);
    }
    const conflictRecordId = item['conflictRecordId'];
    if (conflictRecordId !== undefined && typeof conflictRecordId !== 'string') return err(`${at}.conflictRecordId: must be a string`);
    const crdtMergeProof = item['crdtMergeProof'];
    if (crdtMergeProof !== undefined && typeof crdtMergeProof !== 'string') return err(`${at}.crdtMergeProof: must be a string`);

    mutations.push({
      mutationId: item['mutationId'],
      clientId: item['clientId'],
      entityId: item['entityId'],
      operation: op as SyncMutationOperation,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(baseVersion !== undefined ? { baseVersion } : {}),
      ...(hlc !== undefined ? { hlc } : {}),
      ...(vectorClock !== undefined ? { vectorClock } : {}),
      ...(wallClockOnly !== undefined ? { wallClockOnly } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(amountMinorUnits !== undefined ? { amountMinorUnits } : {}),
      ...(resolution !== undefined ? { resolution: resolution as SyncMutationResolution } : {}),
      ...(conflictRecordId !== undefined ? { conflictRecordId } : {}),
      ...(crdtMergeProof !== undefined ? { crdtMergeProof } : {}),
    });
  }

  let replayCheck: ReplayVerificationProof | undefined;
  if (raw['replayCheck'] !== undefined) {
    const r = raw['replayCheck'];
    if (!isRecord(r)) return err('replayCheck must be an object');
    if (typeof r['firstPassStateHash'] !== 'string' || typeof r['secondPassStateHash'] !== 'string') {
      return err('replayCheck state hashes must be strings');
    }
    if (!isNonNegativeInt(r['firstPassRowCount']) || !isNonNegativeInt(r['secondPassRowCount'])) {
      return err('replayCheck row counts must be non-negative integers');
    }
    if (!isNonNegativeInt(r['duplicateEffectsDetected'])) return err('replayCheck.duplicateEffectsDetected must be a non-negative integer');
    const dupCharges = r['duplicateChargesDetected'];
    if (dupCharges !== undefined && !isNonNegativeInt(dupCharges)) {
      return err('replayCheck.duplicateChargesDetected must be a non-negative integer');
    }
    replayCheck = {
      firstPassStateHash: r['firstPassStateHash'],
      secondPassStateHash: r['secondPassStateHash'],
      firstPassRowCount: r['firstPassRowCount'],
      secondPassRowCount: r['secondPassRowCount'],
      duplicateEffectsDetected: r['duplicateEffectsDetected'],
      ...(dupCharges !== undefined ? { duplicateChargesDetected: dupCharges } : {}),
    };
  }

  let outboxQueue: OutboxQueueTelemetry | undefined;
  if (raw['outboxQueue'] !== undefined) {
    const q = raw['outboxQueue'];
    if (!isRecord(q)) return err('outboxQueue must be an object');
    if (typeof q['durableStorage'] !== 'boolean') return err('outboxQueue.durableStorage must be a boolean');
    if (!isNonNegativeInt(q['pendingCount'])) return err('outboxQueue.pendingCount must be a non-negative integer');
    if (!Array.isArray(q['entries'])) return err('outboxQueue.entries must be an array');
    const entries: OutboxQueueEntry[] = [];
    for (let i = 0; i < q['entries'].length; i++) {
      const e = q['entries'][i];
      const at = `outboxQueue.entries[${i}]`;
      if (!isRecord(e)) return err(`${at}: must be an object`);
      if (!isNonEmptyString(e['entryId'])) return err(`${at}.entryId: must be a non-empty string`);
      const st = e['status'];
      if (typeof st !== 'string' || !VALID_OUTBOX_STATUSES.has(st as OutboxEntryStatus)) {
        return err(`${at}.status: must be pending, retrying, acked, dead_letter, or dropped`);
      }
      if (!isNonNegativeInt(e['attempts'])) return err(`${at}.attempts: must be a non-negative integer`);
      if (typeof e['maxAttempts'] !== 'number' || !Number.isInteger(e['maxAttempts'])) {
        return err(`${at}.maxAttempts: must be an integer`);
      }
      const idempotencyKey = e['idempotencyKey'];
      if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') return err(`${at}.idempotencyKey: must be a string`);
      let backoffMs: number[] | undefined;
      if (e['backoffMs'] !== undefined) {
        if (!Array.isArray(e['backoffMs']) || !e['backoffMs'].every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) {
          return err(`${at}.backoffMs: must be an array of finite numbers`);
        }
        backoffMs = e['backoffMs'];
      }
      const deadLetterAlerted = e['deadLetterAlerted'];
      if (deadLetterAlerted !== undefined && typeof deadLetterAlerted !== 'boolean') {
        return err(`${at}.deadLetterAlerted: must be a boolean`);
      }
      const enqueuedAt = e['enqueuedAt'];
      if (enqueuedAt !== undefined && typeof enqueuedAt !== 'string') return err(`${at}.enqueuedAt: must be a string`);
      entries.push({
        entryId: e['entryId'],
        status: st as OutboxEntryStatus,
        attempts: e['attempts'],
        maxAttempts: e['maxAttempts'],
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(backoffMs !== undefined ? { backoffMs } : {}),
        ...(deadLetterAlerted !== undefined ? { deadLetterAlerted } : {}),
        ...(enqueuedAt !== undefined ? { enqueuedAt } : {}),
      });
    }
    outboxQueue = { durableStorage: q['durableStorage'], pendingCount: q['pendingCount'], entries };
  }

  return ok({
    syncId: raw['syncId'],
    evaluatedAt: raw['evaluatedAt'],
    conflictStrategy: strategy as SyncConflictStrategy,
    ...(initialState !== undefined ? { initialState } : {}),
    mutations,
    ...(replayCheck !== undefined ? { replayCheck } : {}),
    ...(outboxQueue !== undefined ? { outboxQueue } : {}),
  });
}
