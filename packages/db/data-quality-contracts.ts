// Deterministic dataset/table data-quality contract validator (OS #5 data-quality gate).
// Pure: zero wall clock, zero randomness, zero I/O. Verifies row batches or table summary profiles against
// freshness SLAs, volume bounds (0-row truncation & synthetic spike detection), null-rate ceilings, primary/unique
// keys, cross-table referential integrity (orphan foreign keys), and domain/enum/range/minor-unit invariants.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord } from '../contract/contract.api.ts';

export const DATA_QUALITY_SCHEMA = 'siso.data-quality/1' as const;

export type DataQualitySeverity = 'warning' | 'critical';

export type DataQualityViolationCode =
  | 'INVALID_CONTRACT_INPUT'
  | 'FRESHNESS_SLA_BREACHED'
  | 'FRESHNESS_TIMESTAMP_INVALID'
  | 'SILENT_EMPTY_TRUNCATION'
  | 'VOLUME_BELOW_MIN'
  | 'VOLUME_ABOVE_MAX'
  | 'VOLUME_SPIKE_DETECTED'
  | 'NULL_RATE_EXCEEDED'
  | 'PRIMARY_KEY_NULL'
  | 'PRIMARY_KEY_DUPLICATE'
  | 'UNIQUE_KEY_DUPLICATE'
  | 'MISSING_PARENT_TABLE'
  | 'ORPHAN_FOREIGN_KEY'
  | 'NON_FINITE_NUMBER'
  | 'DOMAIN_INVARIANT_VIOLATION';

export type DataRow = Readonly<Record<string, unknown>>;

export interface FreshnessContract {
  /** Column containing ISO-8601 timestamp or epoch milliseconds (required for row batches). */
  readonly timestampColumn: string;
  /** Maximum acceptable age in seconds between evaluatedAt and the newest event. */
  readonly maxStaleSeconds: number;
  /** Maximum future clock skew in seconds tolerated for event timestamps. Default 300. */
  readonly maxFutureSkewSeconds?: number;
}

export interface VolumeContract {
  /** Minimum expected row count. Default 1 (catches silent 0-row truncation). */
  readonly minRows?: number;
  /** Optional hard upper ceiling on row count. */
  readonly maxRows?: number;
  /** Optional historical baseline row count for spike/drop detection. */
  readonly baselineRows?: number;
  /** Maximum multiplier vs baselineRows before flagging synthetic duplication spike. Default 10. */
  readonly maxGrowthMultiplier?: number;
}

export interface NullRateRule {
  readonly column: string;
  /** Maximum null rate in [0, 1]. Use 0 for required non-null columns. */
  readonly maxNullRate: number;
  /** Treat whitespace-only / empty strings as null. Default false. */
  readonly treatEmptyStringAsNull?: boolean;
}

export interface ForeignKeyRule {
  readonly column: string;
  readonly parentTable: string;
  readonly parentColumn: string;
  /** If true, null/undefined child foreign keys are permitted. Default false. */
  readonly allowNull?: boolean;
}

export type ColumnInvariantKind =
  | 'non-negative-minor-units'
  | 'iso-date'
  | 'finite-number'
  | 'enum'
  | 'range'
  | 'non-empty-string';

export interface ColumnInvariantRule {
  readonly column: string;
  readonly kind: ColumnInvariantKind;
  readonly allowNull?: boolean;
  readonly allowedValues?: readonly (string | number | boolean)[];
  readonly min?: number;
  readonly max?: number;
  readonly integerOnly?: boolean;
}

export interface DataQualityContract {
  readonly table: string;
  readonly freshness?: FreshnessContract;
  readonly volume?: VolumeContract;
  readonly nullRateCeilings?: readonly NullRateRule[];
  readonly primaryKey?: readonly string[];
  readonly uniqueKeys?: readonly (readonly string[])[];
  readonly foreignKeys?: readonly ForeignKeyRule[];
  readonly columnRules?: readonly ColumnInvariantRule[];
  /** Reject any NaN / Infinity numeric value anywhere in row payloads. Default true. */
  readonly forbidNonFiniteNumbers?: boolean;
}

export interface TableSummaryProfile {
  readonly rowCount: number;
  readonly latestEventAt?: string;
  readonly latestEventAgeSeconds?: number;
  readonly columnNullCounts?: Readonly<Record<string, number>>;
  readonly primaryKeyNullCount?: number;
  readonly primaryKeyDuplicateCount?: number;
  readonly uniqueViolationCounts?: Readonly<Record<string, number>>;
  readonly orphanForeignKeyCounts?: Readonly<Record<string, number>>;
  readonly nonFiniteValueCount?: number;
  readonly domainViolationCounts?: Readonly<Record<string, number>>;
}

export type DataQualityDataset =
  | {
      readonly mode: 'rows';
      readonly evaluatedAt: string;
      readonly rows: readonly DataRow[];
      /** Parent tables keyed by parentTable name for cross-table referential integrity checks. */
      readonly parentTables?: Readonly<Record<string, readonly DataRow[]>>;
    }
  | {
      readonly mode: 'profile';
      readonly evaluatedAt: string;
      readonly profile: TableSummaryProfile;
    };

export interface DataQualityViolation {
  readonly code: DataQualityViolationCode;
  readonly severity: DataQualitySeverity;
  readonly column?: string;
  readonly message: string;
  readonly count: number;
  readonly sampleRowIndices?: readonly number[];
  readonly actual?: number | string;
  readonly limit?: number | string;
}

export interface DataQualityChecks {
  readonly freshness: boolean;
  readonly volume: boolean;
  readonly nullRates: boolean;
  readonly uniqueness: boolean;
  readonly referentialIntegrity: boolean;
  readonly domainInvariants: boolean;
}

export interface DataQualityReport {
  readonly schema: typeof DATA_QUALITY_SCHEMA;
  readonly ok: boolean;
  readonly table: string;
  readonly mode: 'rows' | 'profile';
  readonly evaluatedAt: string;
  readonly rowsEvaluated: number;
  readonly latestEventAgeSeconds: number | null;
  readonly checks: DataQualityChecks;
  readonly violations: readonly DataQualityViolation[];
  readonly counts: Readonly<Record<DataQualityViolationCode, number>>;
}

const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const SAMPLE_LIMIT = 8;
const DEFAULT_MAX_GROWTH_MULTIPLIER = 10;
const DEFAULT_MAX_FUTURE_SKEW_SECONDS = 300;

/** Strictly validate an ISO-8601 date (`YYYY-MM-DD`) or timestamp, rejecting invalid calendar dates like Feb 30. */
export function isValidIsoDateString(value: string): boolean {
  const trimmed = value.trim();
  const dateMatch = ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateMatch !== null) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }
  const dtMatch = ISO_DATETIME_RE.exec(trimmed);
  if (dtMatch === null) return false;
  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const cal = new Date(Date.UTC(year, month - 1, day));
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) return false;
  return Number.isFinite(Date.parse(trimmed));
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : null;
  if (typeof raw === 'string') {
    if (!isValidIsoDateString(raw)) return null;
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function isNullish(value: unknown, treatEmptyStringAsNull: boolean): boolean {
  if (value === null || value === undefined) return true;
  if (treatEmptyStringAsNull && typeof value === 'string' && value.trim() === '') return true;
  return false;
}

function serializeKeyPart(value: unknown): string {
  if (typeof value === 'string') return `s:${value}`;
  if (typeof value === 'number') return `n:${Object.is(value, -0) ? '0' : String(value)}`;
  if (typeof value === 'boolean') return `b:${String(value)}`;
  if (typeof value === 'bigint') return `i:${value.toString()}`;
  return `j:${JSON.stringify(value)}`;
}

function emptyCounts(): Record<DataQualityViolationCode, number> {
  return {
    INVALID_CONTRACT_INPUT: 0,
    FRESHNESS_SLA_BREACHED: 0,
    FRESHNESS_TIMESTAMP_INVALID: 0,
    SILENT_EMPTY_TRUNCATION: 0,
    VOLUME_BELOW_MIN: 0,
    VOLUME_ABOVE_MAX: 0,
    VOLUME_SPIKE_DETECTED: 0,
    NULL_RATE_EXCEEDED: 0,
    PRIMARY_KEY_NULL: 0,
    PRIMARY_KEY_DUPLICATE: 0,
    UNIQUE_KEY_DUPLICATE: 0,
    MISSING_PARENT_TABLE: 0,
    ORPHAN_FOREIGN_KEY: 0,
    NON_FINITE_NUMBER: 0,
    DOMAIN_INVARIANT_VIOLATION: 0,
  };
}

function checkVolume(
  rowCount: number,
  volume: VolumeContract | undefined,
  violations: DataQualityViolation[],
): boolean {
  if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
    violations.push({
      code: 'INVALID_CONTRACT_INPUT',
      severity: 'critical',
      message: `rowCount must be a non-negative integer, got ${String(rowCount)}`,
      count: 1,
      actual: String(rowCount),
    });
    return false;
  }
  const minRows = volume?.minRows ?? 1;
  let okFlag = true;
  if (rowCount === 0 && minRows >= 1) {
    okFlag = false;
    violations.push({
      code: 'SILENT_EMPTY_TRUNCATION',
      severity: 'critical',
      message: `table has 0 rows (silent truncation suspected; minRows=${minRows})`,
      count: 1,
      actual: 0,
      limit: minRows,
    });
  } else if (rowCount < minRows) {
    okFlag = false;
    violations.push({
      code: 'VOLUME_BELOW_MIN',
      severity: 'critical',
      message: `row count ${rowCount} is below minRows ${minRows}`,
      count: 1,
      actual: rowCount,
      limit: minRows,
    });
  }

  if (volume?.maxRows !== undefined && rowCount > volume.maxRows) {
    okFlag = false;
    violations.push({
      code: 'VOLUME_ABOVE_MAX',
      severity: 'critical',
      message: `row count ${rowCount} exceeds maxRows ${volume.maxRows}`,
      count: 1,
      actual: rowCount,
      limit: volume.maxRows,
    });
  }

  if (volume?.baselineRows !== undefined) {
    const mult = volume.maxGrowthMultiplier ?? DEFAULT_MAX_GROWTH_MULTIPLIER;
    if (volume.baselineRows > 0 && mult > 0) {
      const spikeLimit = volume.baselineRows * mult;
      if (rowCount >= spikeLimit) {
        okFlag = false;
        violations.push({
          code: 'VOLUME_SPIKE_DETECTED',
          severity: 'critical',
          message: `row count ${rowCount} is >= ${mult}x baseline ${volume.baselineRows} (limit ${spikeLimit})`,
          count: 1,
          actual: rowCount,
          limit: spikeLimit,
        });
      }
    }
  }
  return okFlag;
}

function checkFreshnessRows(
  rows: readonly DataRow[],
  evaluatedAtMs: number | null,
  freshness: FreshnessContract | undefined,
  violations: DataQualityViolation[],
): { ok: boolean; latestAgeSeconds: number | null } {
  if (freshness === undefined) return { ok: true, latestAgeSeconds: null };
  if (evaluatedAtMs === null) {
    violations.push({
      code: 'FRESHNESS_TIMESTAMP_INVALID',
      severity: 'critical',
      column: freshness.timestampColumn,
      message: 'evaluatedAt must be a valid ISO-8601 timestamp to verify freshness SLA',
      count: 1,
    });
    return { ok: false, latestAgeSeconds: null };
  }
  if (rows.length === 0) {
    violations.push({
      code: 'FRESHNESS_SLA_BREACHED',
      severity: 'critical',
      column: freshness.timestampColumn,
      message: 'cannot verify freshness SLA on empty dataset (0 rows)',
      count: 1,
      limit: freshness.maxStaleSeconds,
    });
    return { ok: false, latestAgeSeconds: null };
  }

  let latestMs: number | null = null;
  let invalidCount = 0;
  const badIndices: number[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined) continue;
    const ts = parseTimestampMs(row[freshness.timestampColumn]);
    if (ts === null) {
      invalidCount += 1;
      if (badIndices.length < SAMPLE_LIMIT) badIndices.push(i);
      continue;
    }
    if (latestMs === null || ts > latestMs) latestMs = ts;
  }

  let okFlag = true;
  if (invalidCount > 0) {
    okFlag = false;
    violations.push({
      code: 'FRESHNESS_TIMESTAMP_INVALID',
      severity: 'critical',
      column: freshness.timestampColumn,
      message: `${invalidCount} row(s) have missing or invalid timestamp in "${freshness.timestampColumn}"`,
      count: invalidCount,
      sampleRowIndices: badIndices,
    });
  }
  if (latestMs === null) return { ok: false, latestAgeSeconds: null };

  const skew = freshness.maxFutureSkewSeconds ?? DEFAULT_MAX_FUTURE_SKEW_SECONDS;
  const ageSeconds = (evaluatedAtMs - latestMs) / 1000;
  if (ageSeconds < -skew) {
    okFlag = false;
    violations.push({
      code: 'FRESHNESS_TIMESTAMP_INVALID',
      severity: 'critical',
      column: freshness.timestampColumn,
      message: `latest timestamp in "${freshness.timestampColumn}" is ${Math.abs(ageSeconds).toFixed(1)}s in the future (max skew ${skew}s)`,
      count: 1,
      actual: Number(ageSeconds.toFixed(3)),
      limit: -skew,
    });
    return { ok: false, latestAgeSeconds: ageSeconds };
  }
  const clampedAge = Math.max(0, ageSeconds);
  if (clampedAge > freshness.maxStaleSeconds) {
    okFlag = false;
    violations.push({
      code: 'FRESHNESS_SLA_BREACHED',
      severity: 'critical',
      column: freshness.timestampColumn,
      message: `latest event age ${clampedAge.toFixed(1)}s exceeds freshness SLA ${freshness.maxStaleSeconds}s`,
      count: 1,
      actual: Number(clampedAge.toFixed(3)),
      limit: freshness.maxStaleSeconds,
    });
  }
  return { ok: okFlag, latestAgeSeconds: clampedAge };
}

function checkNullRatesRows(
  rows: readonly DataRow[],
  rules: readonly NullRateRule[] | undefined,
  violations: DataQualityViolation[],
): boolean {
  if (rules === undefined || rules.length === 0 || rows.length === 0) return true;
  let okFlag = true;
  for (const rule of rules) {
    if (!Number.isFinite(rule.maxNullRate) || rule.maxNullRate < 0 || rule.maxNullRate > 1) {
      okFlag = false;
      violations.push({
        code: 'INVALID_CONTRACT_INPUT',
        severity: 'critical',
        column: rule.column,
        message: `maxNullRate for "${rule.column}" must be in [0, 1]`,
        count: 1,
        actual: String(rule.maxNullRate),
      });
      continue;
    }
    const treatEmpty = rule.treatEmptyStringAsNull ?? false;
    let nullCount = 0;
    const sampleIndices: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      if (isNullish(row[rule.column], treatEmpty)) {
        nullCount += 1;
        if (sampleIndices.length < SAMPLE_LIMIT) sampleIndices.push(i);
      }
    }
    const rate = nullCount / rows.length;
    if (rate > rule.maxNullRate) {
      okFlag = false;
      const pct = (rate * 100).toFixed(2);
      const maxPct = (rule.maxNullRate * 100).toFixed(2);
      violations.push({
        code: 'NULL_RATE_EXCEEDED',
        severity: 'critical',
        column: rule.column,
        message: `column "${rule.column}" null rate ${pct}% (${nullCount}/${rows.length}) exceeds ceiling ${maxPct}%`,
        count: nullCount,
        sampleRowIndices: sampleIndices,
        actual: Number(rate.toFixed(6)),
        limit: rule.maxNullRate,
      });
    }
  }
  return okFlag;
}

function checkKeySetUniqueness(
  rows: readonly DataRow[],
  columns: readonly string[],
  isPrimary: boolean,
  violations: DataQualityViolation[],
): boolean {
  let okFlag = true;
  const seen = new Set<string>();
  const nullIndices: number[] = [];
  const dupIndices: number[] = [];
  let nullCount = 0;
  let dupCount = 0;
  const colLabel = columns.join('+');

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined) continue;
    let hasNull = false;
    const parts: string[] = [];
    for (const col of columns) {
      const val = row[col];
      if (val === null || val === undefined) {
        hasNull = true;
        break;
      }
      parts.push(serializeKeyPart(val));
    }
    if (hasNull) {
      if (isPrimary) {
        nullCount += 1;
        if (nullIndices.length < SAMPLE_LIMIT) nullIndices.push(i);
      }
      continue;
    }
    const composite = parts.join('\u001f');
    if (seen.has(composite)) {
      dupCount += 1;
      if (dupIndices.length < SAMPLE_LIMIT) dupIndices.push(i);
    } else {
      seen.add(composite);
    }
  }

  if (isPrimary && nullCount > 0) {
    okFlag = false;
    violations.push({
      code: 'PRIMARY_KEY_NULL',
      severity: 'critical',
      column: colLabel,
      message: `${nullCount} row(s) have null/missing primary key (${colLabel})`,
      count: nullCount,
      sampleRowIndices: nullIndices,
    });
  }
  if (dupCount > 0) {
    okFlag = false;
    violations.push({
      code: isPrimary ? 'PRIMARY_KEY_DUPLICATE' : 'UNIQUE_KEY_DUPLICATE',
      severity: 'critical',
      column: colLabel,
      message: `${dupCount} duplicate ${isPrimary ? 'primary' : 'unique'} key(s) on (${colLabel})`,
      count: dupCount,
      sampleRowIndices: dupIndices,
    });
  }
  return okFlag;
}

function checkReferentialIntegrityRows(
  rows: readonly DataRow[],
  foreignKeys: readonly ForeignKeyRule[] | undefined,
  parentTables: Readonly<Record<string, readonly DataRow[]>> | undefined,
  violations: DataQualityViolation[],
): boolean {
  if (foreignKeys === undefined || foreignKeys.length === 0) return true;
  let okFlag = true;
  for (const fk of foreignKeys) {
    const parentRows = parentTables?.[fk.parentTable];
    if (parentRows === undefined) {
      okFlag = false;
      violations.push({
        code: 'MISSING_PARENT_TABLE',
        severity: 'critical',
        column: fk.column,
        message: `parent table "${fk.parentTable}" missing for foreign key ${fk.column} -> ${fk.parentTable}.${fk.parentColumn}`,
        count: 1,
      });
      continue;
    }
    const parentKeys = new Set<string>();
    for (const pRow of parentRows) {
      const val = pRow[fk.parentColumn];
      if (val !== null && val !== undefined) parentKeys.add(serializeKeyPart(val));
    }
    let orphanCount = 0;
    const sampleIndices: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      const val = row[fk.column];
      if (val === null || val === undefined) {
        if (fk.allowNull !== true) {
          orphanCount += 1;
          if (sampleIndices.length < SAMPLE_LIMIT) sampleIndices.push(i);
        }
        continue;
      }
      if (!parentKeys.has(serializeKeyPart(val))) {
        orphanCount += 1;
        if (sampleIndices.length < SAMPLE_LIMIT) sampleIndices.push(i);
      }
    }
    if (orphanCount > 0) {
      okFlag = false;
      violations.push({
        code: 'ORPHAN_FOREIGN_KEY',
        severity: 'critical',
        column: fk.column,
        message: `${orphanCount} orphan foreign key(s) in "${fk.column}" not present in ${fk.parentTable}.${fk.parentColumn}`,
        count: orphanCount,
        sampleRowIndices: sampleIndices,
      });
    }
  }
  return okFlag;
}

function checkColumnInvariantValue(val: unknown, rule: ColumnInvariantRule): boolean {
  switch (rule.kind) {
    case 'non-negative-minor-units':
      return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0;
    case 'iso-date':
      return typeof val === 'string' && isValidIsoDateString(val);
    case 'finite-number':
      return typeof val === 'number' && Number.isFinite(val);
    case 'non-empty-string':
      return typeof val === 'string' && val.trim().length > 0;
    case 'enum':
      return (
        (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean')
        && rule.allowedValues !== undefined
        && rule.allowedValues.includes(val)
      );
    case 'range': {
      if (typeof val !== 'number' || !Number.isFinite(val)) return false;
      if (rule.integerOnly === true && !Number.isSafeInteger(val)) return false;
      if (rule.min !== undefined && val < rule.min) return false;
      if (rule.max !== undefined && val > rule.max) return false;
      return true;
    }
    default:
      return false;
  }
}

function checkDomainInvariantsRows(
  rows: readonly DataRow[],
  columnRules: readonly ColumnInvariantRule[] | undefined,
  forbidNonFiniteNumbers: boolean,
  violations: DataQualityViolation[],
): boolean {
  let okFlag = true;
  if (forbidNonFiniteNumbers) {
    let nonFiniteCount = 0;
    const sampleIndices: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      for (const val of Object.values(row)) {
        if (typeof val === 'number' && !Number.isFinite(val)) {
          nonFiniteCount += 1;
          if (sampleIndices.length < SAMPLE_LIMIT) sampleIndices.push(i);
          break;
        }
      }
    }
    if (nonFiniteCount > 0) {
      okFlag = false;
      violations.push({
        code: 'NON_FINITE_NUMBER',
        severity: 'critical',
        message: `${nonFiniteCount} row(s) contain NaN or Infinity numeric values`,
        count: nonFiniteCount,
        sampleRowIndices: sampleIndices,
      });
    }
  }

  if (columnRules === undefined) return okFlag;
  for (const rule of columnRules) {
    let badCount = 0;
    const sampleIndices: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      const val = row[rule.column];
      if (val === null || val === undefined) {
        if (rule.allowNull === true) continue;
        badCount += 1;
        if (sampleIndices.length < SAMPLE_LIMIT) sampleIndices.push(i);
        continue;
      }
      if (!checkColumnInvariantValue(val, rule)) {
        badCount += 1;
        if (sampleIndices.length < SAMPLE_LIMIT) sampleIndices.push(i);
      }
    }
    if (badCount > 0) {
      okFlag = false;
      violations.push({
        code: 'DOMAIN_INVARIANT_VIOLATION',
        severity: 'critical',
        column: rule.column,
        message: `${badCount} row(s) failed ${rule.kind} invariant on column "${rule.column}"`,
        count: badCount,
        sampleRowIndices: sampleIndices,
      });
    }
  }
  return okFlag;
}

function evaluateProfileDataset(
  contract: DataQualityContract,
  evaluatedAt: string,
  profile: TableSummaryProfile,
  violations: DataQualityViolation[],
): { checks: DataQualityChecks; latestEventAgeSeconds: number | null } {
  const evaluatedAtMs = parseTimestampMs(evaluatedAt);
  const volumeOk = checkVolume(profile.rowCount, contract.volume, violations);

  let freshnessOk = true;
  let latestAge: number | null = null;
  if (contract.freshness !== undefined) {
    if (profile.latestEventAgeSeconds !== undefined) {
      if (!Number.isFinite(profile.latestEventAgeSeconds) || profile.latestEventAgeSeconds < 0) {
        freshnessOk = false;
        violations.push({
          code: 'FRESHNESS_TIMESTAMP_INVALID',
          severity: 'critical',
          column: contract.freshness.timestampColumn,
          message: 'profile.latestEventAgeSeconds must be a non-negative finite number',
          count: 1,
        });
      } else {
        latestAge = profile.latestEventAgeSeconds;
        if (latestAge > contract.freshness.maxStaleSeconds) {
          freshnessOk = false;
          violations.push({
            code: 'FRESHNESS_SLA_BREACHED',
            severity: 'critical',
            column: contract.freshness.timestampColumn,
            message: `latest event age ${latestAge}s exceeds freshness SLA ${contract.freshness.maxStaleSeconds}s`,
            count: 1,
            actual: latestAge,
            limit: contract.freshness.maxStaleSeconds,
          });
        }
      }
    } else if (profile.latestEventAt !== undefined && evaluatedAtMs !== null) {
      const latestMs = parseTimestampMs(profile.latestEventAt);
      if (latestMs === null) {
        freshnessOk = false;
        violations.push({
          code: 'FRESHNESS_TIMESTAMP_INVALID',
          severity: 'critical',
          column: contract.freshness.timestampColumn,
          message: `profile.latestEventAt "${profile.latestEventAt}" is not a valid ISO-8601 timestamp`,
          count: 1,
        });
      } else {
        latestAge = Math.max(0, (evaluatedAtMs - latestMs) / 1000);
        if (latestAge > contract.freshness.maxStaleSeconds) {
          freshnessOk = false;
          violations.push({
            code: 'FRESHNESS_SLA_BREACHED',
            severity: 'critical',
            column: contract.freshness.timestampColumn,
            message: `latest event age ${latestAge.toFixed(1)}s exceeds freshness SLA ${contract.freshness.maxStaleSeconds}s`,
            count: 1,
            actual: Number(latestAge.toFixed(3)),
            limit: contract.freshness.maxStaleSeconds,
          });
        }
      }
    } else {
      freshnessOk = false;
      violations.push({
        code: 'FRESHNESS_TIMESTAMP_INVALID',
        severity: 'critical',
        column: contract.freshness.timestampColumn,
        message: 'summary profile missing latestEventAgeSeconds or latestEventAt for freshness SLA',
        count: 1,
      });
    }
  }

  let nullRatesOk = true;
  if (contract.nullRateCeilings !== undefined && profile.rowCount > 0) {
    for (const rule of contract.nullRateCeilings) {
      const count = profile.columnNullCounts?.[rule.column];
      if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
        nullRatesOk = false;
        violations.push({
          code: 'NULL_RATE_EXCEEDED',
          severity: 'critical',
          column: rule.column,
          message: `profile missing valid null count for contracted column "${rule.column}"`,
          count: 1,
        });
        continue;
      }
      const rate = count / profile.rowCount;
      if (rate > rule.maxNullRate) {
        nullRatesOk = false;
        violations.push({
          code: 'NULL_RATE_EXCEEDED',
          severity: 'critical',
          column: rule.column,
          message: `column "${rule.column}" null rate ${(rate * 100).toFixed(2)}% exceeds ceiling ${(rule.maxNullRate * 100).toFixed(2)}%`,
          count,
          actual: Number(rate.toFixed(6)),
          limit: rule.maxNullRate,
        });
      }
    }
  }

  let uniquenessOk = true;
  if (profile.primaryKeyNullCount !== undefined && profile.primaryKeyNullCount > 0) {
    uniquenessOk = false;
    violations.push({
      code: 'PRIMARY_KEY_NULL',
      severity: 'critical',
      message: `${profile.primaryKeyNullCount} null primary key(s) reported in summary profile`,
      count: profile.primaryKeyNullCount,
    });
  }
  if (profile.primaryKeyDuplicateCount !== undefined && profile.primaryKeyDuplicateCount > 0) {
    uniquenessOk = false;
    violations.push({
      code: 'PRIMARY_KEY_DUPLICATE',
      severity: 'critical',
      message: `${profile.primaryKeyDuplicateCount} duplicate primary key(s) reported in summary profile`,
      count: profile.primaryKeyDuplicateCount,
    });
  }
  if (profile.uniqueViolationCounts !== undefined) {
    for (const [keyName, dupCount] of Object.entries(profile.uniqueViolationCounts)) {
      if (dupCount > 0) {
        uniquenessOk = false;
        violations.push({
          code: 'UNIQUE_KEY_DUPLICATE',
          severity: 'critical',
          column: keyName,
          message: `${dupCount} unique key violation(s) on "${keyName}"`,
          count: dupCount,
        });
      }
    }
  }

  let refOk = true;
  if (profile.orphanForeignKeyCounts !== undefined) {
    for (const [col, orphanCount] of Object.entries(profile.orphanForeignKeyCounts)) {
      if (orphanCount > 0) {
        refOk = false;
        violations.push({
          code: 'ORPHAN_FOREIGN_KEY',
          severity: 'critical',
          column: col,
          message: `${orphanCount} orphan foreign key(s) on "${col}"`,
          count: orphanCount,
        });
      }
    }
  }

  let domainOk = true;
  if (profile.nonFiniteValueCount !== undefined && profile.nonFiniteValueCount > 0) {
    domainOk = false;
    violations.push({
      code: 'NON_FINITE_NUMBER',
      severity: 'critical',
      message: `${profile.nonFiniteValueCount} NaN/Infinity value(s) reported in summary profile`,
      count: profile.nonFiniteValueCount,
    });
  }
  if (profile.domainViolationCounts !== undefined) {
    for (const [col, badCount] of Object.entries(profile.domainViolationCounts)) {
      if (badCount > 0) {
        domainOk = false;
        violations.push({
          code: 'DOMAIN_INVARIANT_VIOLATION',
          severity: 'critical',
          column: col,
          message: `${badCount} domain invariant violation(s) on "${col}"`,
          count: badCount,
        });
      }
    }
  }

  return {
    checks: {
      freshness: freshnessOk,
      volume: volumeOk,
      nullRates: nullRatesOk,
      uniqueness: uniquenessOk,
      referentialIntegrity: refOk,
      domainInvariants: domainOk,
    },
    latestEventAgeSeconds: latestAge,
  };
}

/** Validate a dataset (row batch or summary profile) against a declarative data-quality contract. */
export function evaluateDataQualityContract(
  contract: DataQualityContract,
  dataset: DataQualityDataset,
): DataQualityReport {
  const violations: DataQualityViolation[] = [];
  if (contract.table.trim() === '') {
    violations.push({
      code: 'INVALID_CONTRACT_INPUT',
      severity: 'critical',
      message: 'contract.table must be a non-empty string',
      count: 1,
    });
  }

  let checks: DataQualityChecks;
  let latestEventAgeSeconds: number | null;
  let rowsEvaluated: number;

  if (dataset.mode === 'profile') {
    rowsEvaluated = dataset.profile.rowCount;
    const res = evaluateProfileDataset(contract, dataset.evaluatedAt, dataset.profile, violations);
    checks = res.checks;
    latestEventAgeSeconds = res.latestEventAgeSeconds;
  } else {
    rowsEvaluated = dataset.rows.length;
    const evaluatedAtMs = parseTimestampMs(dataset.evaluatedAt);
    const volumeOk = checkVolume(dataset.rows.length, contract.volume, violations);
    const freshnessRes = checkFreshnessRows(dataset.rows, evaluatedAtMs, contract.freshness, violations);
    const nullRatesOk = checkNullRatesRows(dataset.rows, contract.nullRateCeilings, violations);

    let uniquenessOk = true;
    if (contract.primaryKey !== undefined && contract.primaryKey.length > 0) {
      if (!checkKeySetUniqueness(dataset.rows, contract.primaryKey, true, violations)) uniquenessOk = false;
    }
    if (contract.uniqueKeys !== undefined) {
      for (const keyCols of contract.uniqueKeys) {
        if (keyCols.length > 0 && !checkKeySetUniqueness(dataset.rows, keyCols, false, violations)) {
          uniquenessOk = false;
        }
      }
    }

    const refOk = checkReferentialIntegrityRows(
      dataset.rows,
      contract.foreignKeys,
      dataset.parentTables,
      violations,
    );
    const domainOk = checkDomainInvariantsRows(
      dataset.rows,
      contract.columnRules,
      contract.forbidNonFiniteNumbers ?? true,
      violations,
    );

    checks = {
      freshness: freshnessRes.ok,
      volume: volumeOk,
      nullRates: nullRatesOk,
      uniqueness: uniquenessOk,
      referentialIntegrity: refOk,
      domainInvariants: domainOk,
    };
    latestEventAgeSeconds = freshnessRes.latestAgeSeconds;
  }

  const counts = emptyCounts();
  for (const v of violations) counts[v.code] += 1;

  return {
    schema: DATA_QUALITY_SCHEMA,
    ok: violations.length === 0,
    table: contract.table,
    mode: dataset.mode,
    evaluatedAt: dataset.evaluatedAt,
    rowsEvaluated,
    latestEventAgeSeconds,
    checks,
    violations,
    counts,
  };
}

const INVARIANT_KINDS: readonly ColumnInvariantKind[] = [
  'non-negative-minor-units',
  'iso-date',
  'finite-number',
  'enum',
  'range',
  'non-empty-string',
];

function parseStringArray(raw: unknown, field: string): Parsed<readonly string[]> {
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
    return err(`${field} must be an array of strings`);
  }
  return ok(raw);
}

/** Parse and validate raw JSON into a `DataQualityContract`. */
export function parseDataQualityContract(raw: unknown): Parsed<DataQualityContract> {
  if (!isRecord(raw)) return err('data-quality contract must be a JSON object');
  if (typeof raw['table'] !== 'string') return err('contract.table must be a string');

  let freshness: FreshnessContract | undefined;
  if (raw['freshness'] !== undefined) {
    const f = raw['freshness'];
    if (!isRecord(f) || typeof f['timestampColumn'] !== 'string' || typeof f['maxStaleSeconds'] !== 'number') {
      return err('contract.freshness requires timestampColumn (string) and maxStaleSeconds (number)');
    }
    const skew = f['maxFutureSkewSeconds'];
    if (skew !== undefined && typeof skew !== 'number') return err('freshness.maxFutureSkewSeconds must be a number');
    freshness = {
      timestampColumn: f['timestampColumn'],
      maxStaleSeconds: f['maxStaleSeconds'],
      ...(skew !== undefined ? { maxFutureSkewSeconds: skew } : {}),
    };
  }

  let volume: VolumeContract | undefined;
  if (raw['volume'] !== undefined) {
    const v = raw['volume'];
    if (!isRecord(v)) return err('contract.volume must be an object');
    for (const k of ['minRows', 'maxRows', 'baselineRows', 'maxGrowthMultiplier'] as const) {
      if (v[k] !== undefined && typeof v[k] !== 'number') return err(`contract.volume.${k} must be a number`);
    }
    volume = {
      ...(typeof v['minRows'] === 'number' ? { minRows: v['minRows'] } : {}),
      ...(typeof v['maxRows'] === 'number' ? { maxRows: v['maxRows'] } : {}),
      ...(typeof v['baselineRows'] === 'number' ? { baselineRows: v['baselineRows'] } : {}),
      ...(typeof v['maxGrowthMultiplier'] === 'number' ? { maxGrowthMultiplier: v['maxGrowthMultiplier'] } : {}),
    };
  }

  let nullRateCeilings: NullRateRule[] | undefined;
  if (raw['nullRateCeilings'] !== undefined) {
    if (!Array.isArray(raw['nullRateCeilings'])) return err('contract.nullRateCeilings must be an array');
    nullRateCeilings = [];
    for (const item of raw['nullRateCeilings']) {
      if (!isRecord(item) || typeof item['column'] !== 'string' || typeof item['maxNullRate'] !== 'number') {
        return err('each nullRateCeilings entry requires column (string) and maxNullRate (number)');
      }
      const emptyAsNull = item['treatEmptyStringAsNull'];
      if (emptyAsNull !== undefined && typeof emptyAsNull !== 'boolean') {
        return err('treatEmptyStringAsNull must be a boolean');
      }
      nullRateCeilings.push({
        column: item['column'],
        maxNullRate: item['maxNullRate'],
        ...(emptyAsNull !== undefined ? { treatEmptyStringAsNull: emptyAsNull } : {}),
      });
    }
  }

  let primaryKey: readonly string[] | undefined;
  if (raw['primaryKey'] !== undefined) {
    const parsedPk = parseStringArray(raw['primaryKey'], 'contract.primaryKey');
    if (!parsedPk.ok) return parsedPk;
    primaryKey = parsedPk.value;
  }

  let uniqueKeys: (readonly string[])[] | undefined;
  if (raw['uniqueKeys'] !== undefined) {
    if (!Array.isArray(raw['uniqueKeys'])) return err('contract.uniqueKeys must be an array of string arrays');
    uniqueKeys = [];
    for (const entry of raw['uniqueKeys']) {
      const parsedEntry = parseStringArray(entry, 'contract.uniqueKeys[]');
      if (!parsedEntry.ok) return parsedEntry;
      uniqueKeys.push(parsedEntry.value);
    }
  }

  let foreignKeys: ForeignKeyRule[] | undefined;
  if (raw['foreignKeys'] !== undefined) {
    if (!Array.isArray(raw['foreignKeys'])) return err('contract.foreignKeys must be an array');
    foreignKeys = [];
    for (const item of raw['foreignKeys']) {
      if (
        !isRecord(item)
        || typeof item['column'] !== 'string'
        || typeof item['parentTable'] !== 'string'
        || typeof item['parentColumn'] !== 'string'
      ) {
        return err('each foreignKeys entry requires column, parentTable, and parentColumn (strings)');
      }
      const allowNull = item['allowNull'];
      if (allowNull !== undefined && typeof allowNull !== 'boolean') return err('foreignKey.allowNull must be a boolean');
      foreignKeys.push({
        column: item['column'],
        parentTable: item['parentTable'],
        parentColumn: item['parentColumn'],
        ...(allowNull !== undefined ? { allowNull } : {}),
      });
    }
  }

  let columnRules: ColumnInvariantRule[] | undefined;
  if (raw['columnRules'] !== undefined) {
    if (!Array.isArray(raw['columnRules'])) return err('contract.columnRules must be an array');
    columnRules = [];
    for (const item of raw['columnRules']) {
      if (
        !isRecord(item)
        || typeof item['column'] !== 'string'
        || typeof item['kind'] !== 'string'
        || !INVARIANT_KINDS.includes(item['kind'] as ColumnInvariantKind)
      ) {
        return err(`each columnRules entry requires column (string) and kind in ${INVARIANT_KINDS.join(', ')}`);
      }
      const allowNull = item['allowNull'];
      const min = item['min'];
      const max = item['max'];
      const integerOnly = item['integerOnly'];
      const allowedValues = item['allowedValues'];
      if (allowNull !== undefined && typeof allowNull !== 'boolean') return err('columnRule.allowNull must be boolean');
      if (min !== undefined && typeof min !== 'number') return err('columnRule.min must be number');
      if (max !== undefined && typeof max !== 'number') return err('columnRule.max must be number');
      if (integerOnly !== undefined && typeof integerOnly !== 'boolean') return err('columnRule.integerOnly must be boolean');
      if (
        allowedValues !== undefined
        && (!Array.isArray(allowedValues)
          || !allowedValues.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
      ) {
        return err('columnRule.allowedValues must be an array of string/number/boolean');
      }
      columnRules.push({
        column: item['column'],
        kind: item['kind'] as ColumnInvariantKind,
        ...(allowNull !== undefined ? { allowNull } : {}),
        ...(allowedValues !== undefined ? { allowedValues } : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(integerOnly !== undefined ? { integerOnly } : {}),
      });
    }
  }

  const forbidNonFinite = raw['forbidNonFiniteNumbers'];
  if (forbidNonFinite !== undefined && typeof forbidNonFinite !== 'boolean') {
    return err('contract.forbidNonFiniteNumbers must be a boolean');
  }

  return ok({
    table: raw['table'],
    ...(freshness !== undefined ? { freshness } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(nullRateCeilings !== undefined ? { nullRateCeilings } : {}),
    ...(primaryKey !== undefined ? { primaryKey } : {}),
    ...(uniqueKeys !== undefined ? { uniqueKeys } : {}),
    ...(foreignKeys !== undefined ? { foreignKeys } : {}),
    ...(columnRules !== undefined ? { columnRules } : {}),
    ...(forbidNonFinite !== undefined ? { forbidNonFiniteNumbers: forbidNonFinite } : {}),
  });
}

function parseNumberMap(raw: unknown, field: string): Parsed<Readonly<Record<string, number>>> {
  if (!isRecord(raw)) return err(`${field} must be an object of numbers`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'number') return err(`${field}.${k} must be a number`);
    out[k] = v;
  }
  return ok(out);
}

/** Parse and validate raw JSON into a `DataQualityDataset` (`rows` or `profile` mode). */
export function parseDataQualityDataset(raw: unknown): Parsed<DataQualityDataset> {
  if (!isRecord(raw)) return err('dataset must be a JSON object');
  const mode = raw['mode'];
  const evaluatedAt = raw['evaluatedAt'];
  if (typeof evaluatedAt !== 'string') return err('dataset.evaluatedAt must be an ISO-8601 string');

  if (mode === 'rows') {
    if (!Array.isArray(raw['rows']) || !raw['rows'].every((r) => isRecord(r))) {
      return err('dataset.rows must be an array of row objects');
    }
    let parentTables: Record<string, readonly DataRow[]> | undefined;
    if (raw['parentTables'] !== undefined) {
      if (!isRecord(raw['parentTables'])) return err('dataset.parentTables must be an object');
      parentTables = {};
      for (const [tName, tRows] of Object.entries(raw['parentTables'])) {
        if (!Array.isArray(tRows) || !tRows.every((r) => isRecord(r))) {
          return err(`dataset.parentTables.${tName} must be an array of row objects`);
        }
        parentTables[tName] = tRows;
      }
    }
    return ok({
      mode: 'rows',
      evaluatedAt,
      rows: raw['rows'],
      ...(parentTables !== undefined ? { parentTables } : {}),
    });
  }

  if (mode === 'profile') {
    const p = raw['profile'];
    if (!isRecord(p) || typeof p['rowCount'] !== 'number') {
      return err('dataset.profile requires rowCount (number)');
    }
    const latestEventAt = p['latestEventAt'];
    const latestEventAgeSeconds = p['latestEventAgeSeconds'];
    const pkNull = p['primaryKeyNullCount'];
    const pkDup = p['primaryKeyDuplicateCount'];
    const nonFinite = p['nonFiniteValueCount'];
    if (latestEventAt !== undefined && typeof latestEventAt !== 'string') return err('profile.latestEventAt must be string');
    if (latestEventAgeSeconds !== undefined && typeof latestEventAgeSeconds !== 'number') {
      return err('profile.latestEventAgeSeconds must be number');
    }
    if (pkNull !== undefined && typeof pkNull !== 'number') return err('profile.primaryKeyNullCount must be number');
    if (pkDup !== undefined && typeof pkDup !== 'number') return err('profile.primaryKeyDuplicateCount must be number');
    if (nonFinite !== undefined && typeof nonFinite !== 'number') return err('profile.nonFiniteValueCount must be number');

    let columnNullCounts: Readonly<Record<string, number>> | undefined;
    if (p['columnNullCounts'] !== undefined) {
      const m = parseNumberMap(p['columnNullCounts'], 'profile.columnNullCounts');
      if (!m.ok) return m;
      columnNullCounts = m.value;
    }
    let uniqueViolationCounts: Readonly<Record<string, number>> | undefined;
    if (p['uniqueViolationCounts'] !== undefined) {
      const m = parseNumberMap(p['uniqueViolationCounts'], 'profile.uniqueViolationCounts');
      if (!m.ok) return m;
      uniqueViolationCounts = m.value;
    }
    let orphanForeignKeyCounts: Readonly<Record<string, number>> | undefined;
    if (p['orphanForeignKeyCounts'] !== undefined) {
      const m = parseNumberMap(p['orphanForeignKeyCounts'], 'profile.orphanForeignKeyCounts');
      if (!m.ok) return m;
      orphanForeignKeyCounts = m.value;
    }
    let domainViolationCounts: Readonly<Record<string, number>> | undefined;
    if (p['domainViolationCounts'] !== undefined) {
      const m = parseNumberMap(p['domainViolationCounts'], 'profile.domainViolationCounts');
      if (!m.ok) return m;
      domainViolationCounts = m.value;
    }

    return ok({
      mode: 'profile',
      evaluatedAt,
      profile: {
        rowCount: p['rowCount'],
        ...(latestEventAt !== undefined ? { latestEventAt } : {}),
        ...(latestEventAgeSeconds !== undefined ? { latestEventAgeSeconds } : {}),
        ...(columnNullCounts !== undefined ? { columnNullCounts } : {}),
        ...(pkNull !== undefined ? { primaryKeyNullCount: pkNull } : {}),
        ...(pkDup !== undefined ? { primaryKeyDuplicateCount: pkDup } : {}),
        ...(uniqueViolationCounts !== undefined ? { uniqueViolationCounts } : {}),
        ...(orphanForeignKeyCounts !== undefined ? { orphanForeignKeyCounts } : {}),
        ...(nonFinite !== undefined ? { nonFiniteValueCount: nonFinite } : {}),
        ...(domainViolationCounts !== undefined ? { domainViolationCounts } : {}),
      },
    });
  }

  return err('dataset.mode must be "rows" or "profile"');
}
