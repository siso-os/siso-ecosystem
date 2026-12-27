// Pure multi-window burn-rate SLO evaluator, quiet-SLO refusal guard, and WAL replication lag sampler.
// Strictly pure (.core.ts): no wall clock (nowMs is passed in), no randomness, no I/O.

export type BurnWindowId = 'fast-1h-5m' | 'mid-6h-30m' | 'slow-72h-6h';
export type BurnSeverity = 'page' | 'ticket';

export interface BurnWindowSpec {
  readonly id: BurnWindowId;
  readonly longWindowMinutes: number;
  readonly shortWindowMinutes: number;
  readonly burnMultiplier: number;
  readonly severity: BurnSeverity;
}

/** Standard Google SRE multi-window burn-rate alert tiers: 1h/5m @14.4x, 6h/30m @6x, 72h/6h @1x. */
export const MULTI_WINDOW_BURN_SPECS: readonly BurnWindowSpec[] = [
  { id: 'fast-1h-5m', longWindowMinutes: 60, shortWindowMinutes: 5, burnMultiplier: 14.4, severity: 'page' },
  { id: 'mid-6h-30m', longWindowMinutes: 360, shortWindowMinutes: 30, burnMultiplier: 6, severity: 'page' },
  { id: 'slow-72h-6h', longWindowMinutes: 4320, shortWindowMinutes: 360, burnMultiplier: 1, severity: 'ticket' },
] as const;

export interface WindowCounts {
  readonly total: number;
  readonly errors: number;
}

export interface BurnWindowObservation {
  readonly long: WindowCounts;
  readonly short: WindowCounts;
}

export interface MultiWindowSloInput {
  /** Allowed error ratio (e.g. 0.001 for 99.9% availability). Must satisfy 0 < errorBudgetRatio < 1. */
  readonly errorBudgetRatio: number;
  /** Minimum requests required in each long window before accepting an "ok" verdict. */
  readonly minRequestsLong: number;
  /** Minimum requests required in each short window before accepting an "ok" verdict. */
  readonly minRequestsShort: number;
  readonly windows: Readonly<Record<BurnWindowId, BurnWindowObservation>>;
}

export interface QuietSloRefusal {
  readonly refused: boolean;
  readonly reason: 'ok' | 'invalid-input' | 'zero-denominator' | 'quiet-window';
  readonly detail: string;
}

/** Refuse to certify an SLO window when traffic is zero or below the minimum meaningful denominator. */
export function refuseQuietSlo(total: number, minRequests: number, label = 'window'): QuietSloRefusal {
  if (!Number.isSafeInteger(total) || total < 0) {
    return { refused: true, reason: 'invalid-input', detail: `${label}: total must be a non-negative safe integer` };
  }
  if (!Number.isSafeInteger(minRequests) || minRequests <= 0) {
    return { refused: true, reason: 'invalid-input', detail: `${label}: minRequests must be a positive safe integer` };
  }
  if (total === 0) {
    return { refused: true, reason: 'zero-denominator', detail: `${label}: zero requests cannot prove SLO health` };
  }
  if (total < minRequests) {
    return {
      refused: true,
      reason: 'quiet-window',
      detail: `${label}: ${total} requests is below minimum denominator ${minRequests}`,
    };
  }
  return { refused: false, reason: 'ok', detail: `${label}: denominator ok (${total} >= ${minRequests})` };
}

export type SloStatus = 'ok' | 'alert' | 'refused-quiet' | 'invalid';

export interface BurnWindowVerdict {
  readonly id: BurnWindowId;
  readonly severity: BurnSeverity;
  readonly burnMultiplier: number;
  readonly status: SloStatus;
  readonly firing: boolean;
  readonly longBurnRate: number | null;
  readonly shortBurnRate: number | null;
  readonly detail: string;
}

export interface MultiWindowSloReport {
  readonly status: SloStatus;
  readonly shouldPage: boolean;
  readonly shouldTicket: boolean;
  readonly alerts: readonly BurnWindowId[];
  readonly refusedWindows: readonly BurnWindowId[];
  readonly windows: readonly BurnWindowVerdict[];
}

function validateCounts(counts: WindowCounts, label: string): string | null {
  if (!Number.isSafeInteger(counts.total) || counts.total < 0) {
    return `${label}: total must be a non-negative safe integer`;
  }
  if (!Number.isSafeInteger(counts.errors) || counts.errors < 0) {
    return `${label}: errors must be a non-negative safe integer`;
  }
  if (counts.errors > counts.total) {
    return `${label}: errors (${counts.errors}) exceed total (${counts.total})`;
  }
  return null;
}

/**
 * Evaluate all three multi-window burn-rate tiers (1h/5m @14.4x, 6h/30m @6x, 72h/6h @1x).
 * Quiet windows are refused instead of silently marked healthy, while active burn alerts are never masked
 * by another window being quiet.
 */
export function evaluateBurnRateSlo(input: MultiWindowSloInput): MultiWindowSloReport {
  if (!Number.isFinite(input.errorBudgetRatio) || input.errorBudgetRatio <= 0 || input.errorBudgetRatio >= 1) {
    return {
      status: 'invalid',
      shouldPage: false,
      shouldTicket: false,
      alerts: [],
      refusedWindows: [],
      windows: [{
        id: 'fast-1h-5m',
        severity: 'page',
        burnMultiplier: 14.4,
        status: 'invalid',
        firing: false,
        longBurnRate: null,
        shortBurnRate: null,
        detail: 'errorBudgetRatio must be finite and strictly between 0 and 1',
      }],
    };
  }
  if (!Number.isSafeInteger(input.minRequestsLong) || input.minRequestsLong <= 0
    || !Number.isSafeInteger(input.minRequestsShort) || input.minRequestsShort <= 0) {
    return {
      status: 'invalid',
      shouldPage: false,
      shouldTicket: false,
      alerts: [],
      refusedWindows: [],
      windows: [{
        id: 'fast-1h-5m',
        severity: 'page',
        burnMultiplier: 14.4,
        status: 'invalid',
        firing: false,
        longBurnRate: null,
        shortBurnRate: null,
        detail: 'minRequestsLong and minRequestsShort must be positive safe integers',
      }],
    };
  }

  const verdicts: BurnWindowVerdict[] = [];
  const alerts: BurnWindowId[] = [];
  const refusedWindows: BurnWindowId[] = [];
  let hasInvalid = false;
  let shouldPage = false;
  let shouldTicket = false;

  for (const spec of MULTI_WINDOW_BURN_SPECS) {
    const obs = input.windows[spec.id];
    const longInvalid = validateCounts(obs.long, `${spec.id}.long`);
    const shortInvalid = validateCounts(obs.short, `${spec.id}.short`);
    if (longInvalid !== null || shortInvalid !== null) {
      hasInvalid = true;
      verdicts.push({
        id: spec.id,
        severity: spec.severity,
        burnMultiplier: spec.burnMultiplier,
        status: 'invalid',
        firing: false,
        longBurnRate: null,
        shortBurnRate: null,
        detail: longInvalid ?? shortInvalid ?? 'invalid counts',
      });
      continue;
    }

    const longQuiet = refuseQuietSlo(obs.long.total, input.minRequestsLong, `${spec.id}.long`);
    const shortQuiet = refuseQuietSlo(obs.short.total, input.minRequestsShort, `${spec.id}.short`);

    const longBurnRate = obs.long.total > 0 ? (obs.long.errors / obs.long.total) / input.errorBudgetRatio : null;
    const shortBurnRate = obs.short.total > 0 ? (obs.short.errors / obs.short.total) / input.errorBudgetRatio : null;

    if (longQuiet.refused || shortQuiet.refused) {
      refusedWindows.push(spec.id);
      const detail = longQuiet.refused ? longQuiet.detail : shortQuiet.detail;
      verdicts.push({
        id: spec.id,
        severity: spec.severity,
        burnMultiplier: spec.burnMultiplier,
        status: 'refused-quiet',
        firing: false,
        longBurnRate,
        shortBurnRate,
        detail,
      });
      continue;
    }

    const firing = longBurnRate !== null && shortBurnRate !== null
      && longBurnRate >= spec.burnMultiplier
      && shortBurnRate >= spec.burnMultiplier;
    if (firing) {
      alerts.push(spec.id);
      if (spec.severity === 'page') shouldPage = true;
      else shouldTicket = true;
    }
    verdicts.push({
      id: spec.id,
      severity: spec.severity,
      burnMultiplier: spec.burnMultiplier,
      status: firing ? 'alert' : 'ok',
      firing,
      longBurnRate,
      shortBurnRate,
      detail: firing
        ? `${spec.id} burning at long=${String(longBurnRate?.toFixed(2))}x short=${String(shortBurnRate?.toFixed(2))}x (threshold ${spec.burnMultiplier}x)`
        : `${spec.id} within budget (long=${String(longBurnRate?.toFixed(2))}x short=${String(shortBurnRate?.toFixed(2))}x < ${spec.burnMultiplier}x)`,
    });
  }

  const status: SloStatus = hasInvalid
    ? 'invalid'
    : alerts.length > 0
      ? 'alert'
      : refusedWindows.length > 0
        ? 'refused-quiet'
        : 'ok';

  return { status, shouldPage, shouldTicket, alerts, refusedWindows, windows: verdicts };
}

export interface WalLagInput {
  readonly primaryLsnBytes: bigint | number;
  readonly replicaLsnBytes: bigint | number;
  readonly observedAtMs: number;
  readonly nowMs: number;
  readonly maxAgeMs: number;
  readonly maxLagBytes: bigint | number;
}

export interface WalLagSample {
  readonly status: 'ok' | 'lagging' | 'stale' | 'invalid';
  readonly ok: boolean;
  readonly lagBytes: bigint;
  readonly ageMs: number;
  readonly detail: string;
}

function toNonNegativeBigInt(v: bigint | number): bigint | null {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return null;
}

/** Pure WAL replication lag sample validator using injected `nowMs` (rejects future, stale, and reversed LSNs). */
export function walLagSample(input: WalLagInput): WalLagSample {
  const primary = toNonNegativeBigInt(input.primaryLsnBytes);
  const replica = toNonNegativeBigInt(input.replicaLsnBytes);
  const maxLag = toNonNegativeBigInt(input.maxLagBytes);
  if (primary === null || replica === null || maxLag === null) {
    return { status: 'invalid', ok: false, lagBytes: 0n, ageMs: 0, detail: 'LSN and maxLagBytes must be non-negative integers' };
  }
  if (!Number.isFinite(input.observedAtMs) || !Number.isFinite(input.nowMs) || !Number.isFinite(input.maxAgeMs) || input.maxAgeMs <= 0) {
    return { status: 'invalid', ok: false, lagBytes: 0n, ageMs: 0, detail: 'timestamps must be finite and maxAgeMs > 0' };
  }
  if (replica > primary) {
    return { status: 'invalid', ok: false, lagBytes: 0n, ageMs: input.nowMs - input.observedAtMs, detail: 'replica LSN exceeds primary LSN' };
  }
  const ageMs = input.nowMs - input.observedAtMs;
  if (ageMs < 0) {
    return { status: 'invalid', ok: false, lagBytes: primary - replica, ageMs, detail: 'WAL lag sample is future-dated' };
  }
  const lagBytes = primary - replica;
  if (ageMs > input.maxAgeMs) {
    return { status: 'stale', ok: false, lagBytes, ageMs, detail: `WAL lag sample is stale (${ageMs}ms > ${input.maxAgeMs}ms)` };
  }
  if (lagBytes > maxLag) {
    return { status: 'lagging', ok: false, lagBytes, ageMs, detail: `WAL lag ${lagBytes} bytes exceeds cap ${maxLag} bytes` };
  }
  return { status: 'ok', ok: true, lagBytes, ageMs, detail: `WAL lag ok (${lagBytes} bytes, age ${ageMs}ms)` };
}
