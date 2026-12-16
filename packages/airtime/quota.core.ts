// Pure GitHub API quota governor & permanent-error (disk-full/EPERM) backoff engine.
// Prevents background pollers and stuck CI runners from starving active agents of shared API quota.

export type QuotaHealth = 'ok' | 'warn' | 'critical' | 'exhausted';
export type QuotaPolicy = 'allow_all' | 'cache_only_background' | 'pause_background';

export interface ApiBucketSnapshot {
  readonly resource: 'core' | 'graphql' | 'search';
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly resetEpochSec: number;
  readonly windowSec?: number;
}

export interface ApiQuotaAssessment {
  readonly resource: 'core' | 'graphql' | 'search';
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly usedPercent: number;
  readonly burnPerHour: number;
  readonly minutesToReset: number;
  readonly minutesToExhaust: number | null;
  readonly health: QuotaHealth;
  readonly policy: QuotaPolicy;
}

export interface QuotaThresholds {
  readonly warnRemainingRatio: number;
  readonly criticalRemainingRatio: number;
  readonly reserveFloor: number;
}

export const DEFAULT_QUOTA_THRESHOLDS: QuotaThresholds = {
  warnRemainingRatio: 0.35,
  criticalRemainingRatio: 0.15,
  reserveFloor: 500,
};

export function assessApiQuota(
  snapshot: ApiBucketSnapshot,
  nowEpochSec: number,
  thresholds: QuotaThresholds = DEFAULT_QUOTA_THRESHOLDS,
): ApiQuotaAssessment {
  const limit = Math.max(1, Math.floor(snapshot.limit));
  const used = Math.max(0, Math.min(limit, Math.floor(snapshot.used)));
  const remaining = Math.max(0, Math.min(limit, Math.floor(snapshot.remaining)));
  const windowSec = Math.max(60, snapshot.windowSec ?? 3_600);
  const secsUntilReset = Math.max(0, snapshot.resetEpochSec - nowEpochSec);
  const elapsedSec = Math.max(60, windowSec - secsUntilReset);
  const burnPerHour = Math.round((used / elapsedSec) * 3_600);
  const minutesToReset = Number((secsUntilReset / 60).toFixed(1));
  const minutesToExhaust =
    burnPerHour > 0 ? Number(((remaining / burnPerHour) * 60).toFixed(1)) : null;
  const usedPercent = Number(((used / limit) * 100).toFixed(1));
  const remainingRatio = remaining / limit;
  const effectiveReserve = Math.min(Math.floor(limit * 0.25), thresholds.reserveFloor);

  let health: QuotaHealth = 'ok';
  let policy: QuotaPolicy = 'allow_all';

  if (remaining === 0) {
    health = 'exhausted';
    policy = 'pause_background';
  } else if (
    remaining <= effectiveReserve ||
    remainingRatio <= thresholds.criticalRemainingRatio ||
    (minutesToExhaust !== null && minutesToExhaust < minutesToReset * 0.85)
  ) {
    health = 'critical';
    policy = 'pause_background';
  } else if (
    remainingRatio <= thresholds.warnRemainingRatio ||
    (minutesToExhaust !== null && minutesToExhaust < minutesToReset)
  ) {
    health = 'warn';
    policy = 'cache_only_background';
  }

  return {
    resource: snapshot.resource,
    limit,
    used,
    remaining,
    usedPercent,
    burnPerHour,
    minutesToReset,
    minutesToExhaust,
    health,
    policy,
  };
}

export interface DiskFloorDecision {
  readonly blocked: boolean;
  readonly freeGib: number;
  readonly floorGib: number;
  readonly deficitGib: number;
  readonly backoffSeconds: number;
  readonly reason: string;
}

const BYTES_PER_GIB = 1024 * 1024 * 1024;

/**
 * Pure exponential backoff planner for local disk-full CI/sync loops.
 * Replaces 10-second thrashing (360 failed workers/hr + 600-1400 wasted GitHub calls/hr)
 * with bounded 60s -> 180s -> 300s -> 600s sleep until free space recovers above floor.
 */
export function planDiskFloorBackoff(
  freeBytes: number,
  floorBytes: number,
  consecutiveBlocked: number,
  minBackoffSec = 60,
  maxBackoffSec = 600,
): DiskFloorDecision {
  const freeGib = Number((Math.max(0, freeBytes) / BYTES_PER_GIB).toFixed(2));
  const floorGib = Number((Math.max(0, floorBytes) / BYTES_PER_GIB).toFixed(2));
  if (freeBytes >= floorBytes) {
    return {
      blocked: false,
      freeGib,
      floorGib,
      deficitGib: 0,
      backoffSeconds: 0,
      reason: 'disk_above_floor',
    };
  }
  const deficitGib = Number((floorGib - freeGib).toFixed(2));
  const step = Math.max(0, Math.floor(consecutiveBlocked));
  const raw = Math.round(minBackoffSec * Math.pow(2, Math.min(step, 4)));
  const backoffSeconds = Math.min(maxBackoffSec, Math.max(minBackoffSec, raw));
  return {
    blocked: true,
    freeGib,
    floorGib,
    deficitGib,
    backoffSeconds,
    reason: `disk_below_floor_${String(freeGib)}GiB_lt_${String(floorGib)}GiB`,
  };
}
