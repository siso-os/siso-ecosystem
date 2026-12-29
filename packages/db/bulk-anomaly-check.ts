// Deterministic anti-bulk-load and synthetic-burst anomaly detector for SQL/event tables.
// Pure: zero wall clock, zero randomness, zero I/O. Catches identical-timestamp clusters,
// monotonic ID jumps, and synthetic duplicate bursts before fake bulk imports corrupt rollups.
import { err, ok, type Parsed } from '../contract/index.ts';
import { sha256 } from '../contract/contract.api.ts';

export const BULK_ANOMALY_SCHEMA = 'siso.db.bulk-anomaly/1' as const;

export type BulkAnomalyKind =
  | 'identical-timestamp-cluster'
  | 'monotonic-id-jump'
  | 'synthetic-duplicate-burst'
  | 'malformed-timestamp';

export type BulkAnomalySeverity = 'warning' | 'critical';

export interface BulkRow {
  readonly id?: string | number | bigint;
  /** ISO-8601 timestamp string or epoch milliseconds. */
  readonly timestamp: string | number;
  /** Optional explicit dedup/content key; if omitted, derived canonically from `payload`. */
  readonly fingerprint?: string;
  /** Optional structured row fields for canonical content burst detection. */
  readonly payload?: Readonly<Record<string, unknown>>;
  /** Optional table or batch identifier. */
  readonly source?: string;
}

export interface BulkAnomalyOptions {
  /** Minimum rows sharing the same timestamp (or bucket) to flag a cluster. Default 5. */
  readonly identicalTimestampThreshold?: number;
  /** Optional timestamp bucket size in ms (0 = exact ms match). Default 0. */
  readonly timestampBucketMs?: number;
  /** Flag numeric ID step when delta >= baselineStep * ratio AND delta >= monotonicJumpMinDelta. Default 10. */
  readonly monotonicJumpRatio?: number;
  /** Minimum absolute numeric ID jump before ratio triggers. Default 1000. */
  readonly monotonicJumpMinDelta?: number;
  /** Optional hard absolute ceiling on consecutive numeric ID step. */
  readonly monotonicJumpMaxStep?: number;
  /** Minimum rows with identical content fingerprint inside `duplicateBurstWindowMs`. Default 3. */
  readonly duplicateBurstThreshold?: number;
  /** Sliding window in ms for synthetic duplicate burst detection. Default 60_000. */
  readonly duplicateBurstWindowMs?: number;
  /** Payload keys ignored when computing canonical content fingerprint. */
  readonly ignorePayloadKeys?: readonly string[];
  /** Severity level at or above which `report.ok` becomes false. Default 'warning' (fail-closed). */
  readonly failOnSeverity?: BulkAnomalySeverity;
}

export interface BulkAnomalyFinding {
  readonly kind: BulkAnomalyKind;
  readonly severity: BulkAnomalySeverity;
  readonly count: number;
  readonly threshold: number;
  readonly rowIndices: readonly number[];
  readonly detail: string;
  readonly timestampMs?: number;
  readonly prevId?: string;
  readonly nextId?: string;
  readonly delta?: string;
  readonly baselineStep?: string;
  readonly fingerprintHash?: string;
  readonly windowMs?: number;
}

export interface BulkAnomalyReport {
  readonly schema: typeof BULK_ANOMALY_SCHEMA;
  readonly ok: boolean;
  readonly rowsScanned: number;
  readonly findings: readonly BulkAnomalyFinding[];
  readonly counts: Readonly<Record<BulkAnomalyKind, number>>;
}

export interface BulkAnomalySqlSpec {
  readonly table: string;
  readonly idColumn: string;
  readonly timestampColumn: string;
  readonly identicalTimestampThreshold?: number;
  readonly monotonicJumpMinDelta?: number;
}

export interface ParameterizedSql {
  readonly text: string;
  readonly params: readonly number[];
}

export interface BulkAnomalySqlQueries {
  readonly identicalTimestampClusters: ParameterizedSql;
  readonly monotonicIdJumps: ParameterizedSql;
}

const DEFAULT_IGNORE_KEYS: readonly string[] = ['id', 'created_at', 'createdAt', 'updated_at', 'updatedAt', 'timestamp'];
const SAFE_SQL_IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const INTEGER_STR = /^-?\d+$/;

/** Parse an ISO-8601 string or finite numeric epoch ms into integer ms, or null if malformed. */
export function parseTimestampMs(raw: string | number): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^\d{10,16}$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isSafeInteger(num) ? num : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

/** Parse a numeric ID (`bigint`, safe integer `number`, or base-10 integer string) into `bigint`, else null. */
export function parseMonotonicId(raw: string | number | bigint | undefined): bigint | null {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? BigInt(raw) : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (INTEGER_STR.test(trimmed)) return BigInt(trimmed);
  }
  return null;
}

function canonicalValue(val: unknown): string {
  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return JSON.stringify(val);
  if (typeof val === 'bigint') return `"${val.toString()}n"`;
  if (typeof val === 'string') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalValue).join(',')}]`;
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const keys = Object.keys(rec).toSorted();
    const parts: string[] = [];
    for (const k of keys) {
      if (rec[k] !== undefined) parts.push(`${JSON.stringify(k)}:${canonicalValue(rec[k])}`);
    }
    return `{${parts.join(',')}}`;
  }
  if (typeof val === 'symbol') return JSON.stringify(val.toString());
  return JSON.stringify(typeof val);
}

/** Compute a deterministic SHA-256 content fingerprint of a row payload excluding volatile keys. */
export function canonicalPayloadFingerprint(
  payload: Readonly<Record<string, unknown>>,
  ignoreKeys: readonly string[] = DEFAULT_IGNORE_KEYS,
): string {
  const skip = new Set(ignoreKeys);
  const filtered: Record<string, unknown> = {};
  for (const key of Object.keys(payload).toSorted()) {
    if (!skip.has(key) && payload[key] !== undefined) filtered[key] = payload[key];
  }
  return sha256(canonicalValue(filtered)).slice(0, 16);
}

function medianBigInt(sorted: readonly bigint[]): bigint {
  if (sorted.length === 0) return 0n;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0n;
  const lo = sorted[mid - 1] ?? 0n;
  const hi = sorted[mid] ?? 0n;
  return (lo + hi) / 2n;
}

function checkTimestampClusters(
  rows: readonly BulkRow[],
  threshold: number,
  bucketMs: number,
  findings: BulkAnomalyFinding[],
): readonly (number | null)[] {
  const parsedTs: (number | null)[] = [];
  const buckets = new Map<number, number[]>();
  const malformedIndices: number[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === undefined) continue;
    const ts = parseTimestampMs(row.timestamp);
    parsedTs.push(ts);
    if (ts === null) {
      malformedIndices.push(i);
      continue;
    }
    const bucket = bucketMs > 0 ? Math.floor(ts / bucketMs) * bucketMs : ts;
    const list = buckets.get(bucket);
    if (list === undefined) buckets.set(bucket, [i]);
    else list.push(i);
  }

  if (malformedIndices.length > 0) {
    findings.push({
      kind: 'malformed-timestamp',
      severity: 'critical',
      count: malformedIndices.length,
      threshold: 1,
      rowIndices: malformedIndices,
      detail: `${malformedIndices.length} row(s) have unparseable timestamps`,
    });
  }

  const orderedBuckets = [...buckets.entries()].toSorted((a, b) => a[0] - b[0]);
  for (const [tsMs, indices] of orderedBuckets) {
    if (indices.length < threshold) continue;
    findings.push({
      kind: 'identical-timestamp-cluster',
      severity: indices.length >= threshold * 2 ? 'critical' : 'warning',
      count: indices.length,
      threshold,
      rowIndices: indices,
      timestampMs: tsMs,
      detail: `${indices.length} rows share timestamp ${tsMs} (threshold ${threshold}${bucketMs > 0 ? `, bucket ${bucketMs}ms` : ''})`,
    });
  }

  return parsedTs;
}

function checkMonotonicJumps(
  rows: readonly BulkRow[],
  ratio: number,
  minDelta: number,
  maxStep: number | undefined,
  findings: BulkAnomalyFinding[],
): void {
  const entries: { readonly id: bigint; readonly index: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === undefined) continue;
    const id = parseMonotonicId(row.id);
    if (id !== null) entries.push({ id, index: i });
  }
  if (entries.length < 2) return;

  const sorted = entries.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.index - b.index));
  const positiveDeltas: bigint[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev === undefined || curr === undefined) continue;
    const delta = curr.id - prev.id;
    if (delta > 0n) positiveDeltas.push(delta);
  }
  if (positiveDeltas.length === 0) return;

  const sortedDeltas = positiveDeltas.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const baseline = positiveDeltas.length >= 2 ? medianBigInt(sortedDeltas) : 1n;
  const minDeltaBig = BigInt(Math.max(1, Math.trunc(minDelta)));
  const ratioBig = BigInt(Math.max(2, Math.trunc(ratio)));
  const maxStepBig = maxStep === undefined ? null : BigInt(Math.max(1, Math.trunc(maxStep)));

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev === undefined || curr === undefined) continue;
    const delta = curr.id - prev.id;
    if (delta <= 0n) continue;
    const exceedsMax = maxStepBig !== null && delta > maxStepBig;
    const exceedsRatio = baseline > 0n && delta >= minDeltaBig && delta >= baseline * ratioBig;
    if (!exceedsMax && !exceedsRatio) continue;
    findings.push({
      kind: 'monotonic-id-jump',
      severity: 'critical',
      count: 1,
      threshold: Number(maxStepBig ?? minDeltaBig),
      rowIndices: [prev.index, curr.index],
      prevId: prev.id.toString(),
      nextId: curr.id.toString(),
      delta: delta.toString(),
      baselineStep: baseline.toString(),
      detail: `monotonic ID jumped by ${delta.toString()} (${prev.id.toString()} -> ${curr.id.toString()}, baseline step ${baseline.toString()})`,
    });
  }
}

function checkDuplicateBursts(
  rows: readonly BulkRow[],
  parsedTs: readonly (number | null)[],
  threshold: number,
  windowMs: number,
  ignoreKeys: readonly string[],
  findings: BulkAnomalyFinding[],
): void {
  const groups = new Map<string, { readonly ts: number; readonly index: number }[]>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ts = parsedTs[i] ?? null;
    if (row === undefined || ts === null) continue;
    let fpHash: string | null = null;
    if (typeof row.fingerprint === 'string' && row.fingerprint.trim() !== '') {
      fpHash = sha256(row.fingerprint.trim()).slice(0, 16);
    } else if (row.payload !== undefined && Object.keys(row.payload).length > 0) {
      fpHash = canonicalPayloadFingerprint(row.payload, ignoreKeys);
    }
    if (fpHash === null) continue;
    const list = groups.get(fpHash);
    if (list === undefined) groups.set(fpHash, [{ ts, index: i }]);
    else list.push({ ts, index: i });
  }

  for (const [fpHash, rawItems] of [...groups.entries()].toSorted((a, b) => a[0].localeCompare(b[0]))) {
    if (rawItems.length < threshold) continue;
    const items = rawItems.toSorted((a, b) => a.ts - b.ts || a.index - b.index);
    let left = 0;
    let bestCount = 0;
    let bestStart = 0;
    let bestEnd = 0;
    for (let right = 0; right < items.length; right++) {
      const rightItem = items[right];
      if (rightItem === undefined) continue;
      while (left < right) {
        const leftItem = items[left];
        if (leftItem === undefined || rightItem.ts - leftItem.ts <= windowMs) break;
        left++;
      }
      const spanCount = right - left + 1;
      if (spanCount > bestCount) {
        bestCount = spanCount;
        bestStart = left;
        bestEnd = right;
      }
    }
    if (bestCount < threshold) continue;
    const burstSlice = items.slice(bestStart, bestEnd + 1);
    const firstTs = burstSlice[0]?.ts ?? 0;
    findings.push({
      kind: 'synthetic-duplicate-burst',
      severity: bestCount >= threshold * 2 ? 'critical' : 'warning',
      count: bestCount,
      threshold,
      rowIndices: burstSlice.map((item) => item.index),
      timestampMs: firstTs,
      fingerprintHash: fpHash,
      windowMs,
      detail: `${bestCount} duplicate-content rows (fp=${fpHash}) occurred within ${windowMs}ms (threshold ${threshold})`,
    });
  }
}

/**
 * Inspect SQL/event rows deterministically for bulk-load and synthetic-burst corruption patterns:
 * identical-timestamp clusters, monotonic ID jumps, and synthetic duplicate-content bursts.
 */
export function detectBulkAnomalies(rows: readonly BulkRow[], options: BulkAnomalyOptions = {}): BulkAnomalyReport {
  const identicalThreshold = Math.max(2, Math.trunc(options.identicalTimestampThreshold ?? 5));
  const bucketMs = Math.max(0, Math.trunc(options.timestampBucketMs ?? 0));
  const jumpRatio = Math.max(2, Math.trunc(options.monotonicJumpRatio ?? 10));
  const jumpMinDelta = Math.max(1, Math.trunc(options.monotonicJumpMinDelta ?? 1000));
  const burstThreshold = Math.max(2, Math.trunc(options.duplicateBurstThreshold ?? 3));
  const burstWindowMs = Math.max(0, Math.trunc(options.duplicateBurstWindowMs ?? 60_000));
  const ignoreKeys = options.ignorePayloadKeys ?? DEFAULT_IGNORE_KEYS;
  const failOn = options.failOnSeverity ?? 'warning';

  const findings: BulkAnomalyFinding[] = [];
  const parsedTs = checkTimestampClusters(rows, identicalThreshold, bucketMs, findings);
  checkMonotonicJumps(rows, jumpRatio, jumpMinDelta, options.monotonicJumpMaxStep, findings);
  checkDuplicateBursts(rows, parsedTs, burstThreshold, burstWindowMs, ignoreKeys, findings);

  const counts: Record<BulkAnomalyKind, number> = {
    'identical-timestamp-cluster': 0,
    'monotonic-id-jump': 0,
    'synthetic-duplicate-burst': 0,
    'malformed-timestamp': 0,
  };
  for (const f of findings) counts[f.kind] += 1;

  const failed = failOn === 'critical'
    ? findings.some((f) => f.severity === 'critical')
    : findings.length > 0;

  return {
    schema: BULK_ANOMALY_SCHEMA,
    ok: !failed,
    rowsScanned: rows.length,
    findings,
    counts,
  };
}

/** Tagged template that quotes pre-validated SQL identifiers (`SAFE_SQL_IDENT`). */
function sql(parts: TemplateStringsArray, ...identifiers: readonly string[]): string {
  let out = parts[0] ?? '';
  for (let i = 0; i < identifiers.length; i++) {
    const ident = identifiers[i] ?? '';
    if (!SAFE_SQL_IDENT.test(ident)) throw new Error(`invalid SQL identifier: ${ident}`);
    out += `"${ident}"${parts[i + 1] ?? ''}`;
  }
  return out;
}

/** Generate identifier-validated, `$1`-parameterized read-only SQL audit queries for Postgres/SQLite tables. */
export function buildBulkAnomalySql(spec: BulkAnomalySqlSpec): Parsed<BulkAnomalySqlQueries> {
  if (!SAFE_SQL_IDENT.test(spec.table)) return err(`invalid SQL table identifier: ${spec.table}`);
  if (!SAFE_SQL_IDENT.test(spec.idColumn)) return err(`invalid SQL idColumn identifier: ${spec.idColumn}`);
  if (!SAFE_SQL_IDENT.test(spec.timestampColumn)) return err(`invalid SQL timestampColumn identifier: ${spec.timestampColumn}`);
  const threshold = Math.max(2, Math.trunc(spec.identicalTimestampThreshold ?? 5));
  const minDelta = Math.max(1, Math.trunc(spec.monotonicJumpMinDelta ?? 1000));

  const identicalTimestampClusters: ParameterizedSql = {
    text: sql`SELECT ${spec.timestampColumn} AS cluster_ts, COUNT(*) AS row_count
FROM ${spec.table}
GROUP BY ${spec.timestampColumn}
HAVING COUNT(*) >= $1
ORDER BY row_count DESC, cluster_ts ASC;`,
    params: [threshold],
  };

  const monotonicIdJumps: ParameterizedSql = {
    text: sql`WITH ordered AS (
  SELECT ${spec.idColumn} AS curr_id, LAG(${spec.idColumn}) OVER (ORDER BY ${spec.idColumn}) AS prev_id
  FROM ${spec.table}
)
SELECT prev_id, curr_id, (curr_id - prev_id) AS id_delta
FROM ordered
WHERE prev_id IS NOT NULL AND (curr_id - prev_id) >= $1
ORDER BY id_delta DESC, curr_id ASC;`,
    params: [minDelta],
  };

  return ok({ identicalTimestampClusters, monotonicIdJumps });
}
