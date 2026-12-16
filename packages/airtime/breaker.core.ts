// Runaway-loop, bot-block, and clone-storm admission-control circuit breaker.
// Pure state machine sitting IN FRONT of contract.retry() (never a second retry loop).
import type { MonotonicMs } from './types.core.ts';

export type BreakerPhase = 'closed' | 'open' | 'half_open';

export type TripReason =
  | 'regular_cadence_loop'
  | 'identical_error_storm'
  | 'bot_block_fingerprint'
  | 'call_rate_storm'
  | 'byte_budget_storm';

export interface BreakerConfig {
  readonly windowMs: number;
  readonly maxCallsPerWindow: number;
  readonly maxBytesPerWindow: number;
  readonly loopMinSamples: number;
  readonly loopMaxCv: number;
  readonly loopMaxGapMs: number;
  readonly identicalErrorThreshold: number;
  readonly baseCooldownMs: number;
  readonly maxCooldownMs: number;
}

export interface BreakerEvent {
  readonly now: MonotonicMs;
  readonly ok: boolean;
  readonly bytes: number;
  readonly errorFingerprint?: string;
}

export interface BreakerState {
  readonly phase: BreakerPhase;
  readonly strikes: number;
  readonly openUntil: MonotonicMs | null;
  readonly tripReason: TripReason | null;
  readonly events: readonly BreakerEvent[];
  readonly consecutiveErrorFingerprint: string | null;
  readonly consecutiveErrorCount: number;
}

export interface AdmissionDecision {
  readonly allowed: boolean;
  readonly phase: BreakerPhase;
  readonly retryAfterMs: number;
  readonly reason: TripReason | 'ok' | 'half_open_probe';
}

export const DEFAULT_BREAKER_CONFIG: BreakerConfig = {
  windowMs: 600_000,
  maxCallsPerWindow: 24,
  maxBytesPerWindow: 250 * 1024 * 1024,
  loopMinSamples: 8,
  loopMaxCv: 0.25,
  loopMaxGapMs: 150_000,
  identicalErrorThreshold: 3,
  baseCooldownMs: 900_000,
  maxCooldownMs: 14_400_000,
};

const BOT_BLOCK_PATTERNS: readonly RegExp[] = [
  /confirm you.{0,12}not a bot/i,
  /\b429\b|too many requests/i,
  /rate.?limit.?exceeded/i,
  /sign in to confirm/i,
];

export function createBreakerState(): BreakerState {
  return {
    phase: 'closed',
    strikes: 0,
    openUntil: null,
    tripReason: null,
    events: [],
    consecutiveErrorFingerprint: null,
    consecutiveErrorCount: 0,
  };
}

export function isBotBlockFingerprint(fingerprint: string): boolean {
  for (const rx of BOT_BLOCK_PATTERNS) {
    if (rx.test(fingerprint)) return true;
  }
  return false;
}

export function checkAdmission(state: BreakerState, now: MonotonicMs): AdmissionDecision {
  if (state.phase === 'closed') {
    return { allowed: true, phase: 'closed', retryAfterMs: 0, reason: 'ok' };
  }
  if (state.openUntil !== null && now < state.openUntil) {
    return {
      allowed: false,
      phase: 'open',
      retryAfterMs: state.openUntil - now,
      reason: state.tripReason ?? 'identical_error_storm',
    };
  }
  return { allowed: true, phase: 'half_open', retryAfterMs: 0, reason: 'half_open_probe' };
}

function detectRegularCadenceLoop(events: readonly BreakerEvent[], config: BreakerConfig): boolean {
  if (events.length < config.loopMinSamples) return false;
  const recent = events.slice(events.length - config.loopMinSamples);
  const gaps: number[] = [];
  for (let i = 1; i < recent.length; i += 1) {
    const prev = recent[i - 1];
    const curr = recent[i];
    if (prev !== undefined && curr !== undefined) {
      gaps.push(Math.max(0, curr.now - prev.now));
    }
  }
  if (gaps.length < config.loopMinSamples - 1) return false;
  let sum = 0;
  for (const g of gaps) sum += g;
  const mean = sum / gaps.length;
  if (mean <= 0 || mean > config.loopMaxGapMs) return false;
  let varianceSum = 0;
  for (const g of gaps) {
    const diff = g - mean;
    varianceSum += diff * diff;
  }
  const cv = Math.sqrt(varianceSum / gaps.length) / mean;
  return cv <= config.loopMaxCv;
}

function trip(state: BreakerState, now: MonotonicMs, reason: TripReason, config: BreakerConfig): BreakerState {
  const strikes = state.strikes + 1;
  const cooldown = Math.min(config.maxCooldownMs, config.baseCooldownMs * 2 ** (strikes - 1));
  return {
    ...state,
    phase: 'open',
    strikes,
    openUntil: (now + cooldown) as MonotonicMs,
    tripReason: reason,
  };
}

export function recordBreakerEvent(
  state: BreakerState,
  event: BreakerEvent,
  config: BreakerConfig = DEFAULT_BREAKER_CONFIG,
): BreakerState {
  const cutoff = event.now - config.windowMs;
  const pruned = state.events.filter((e) => e.now >= cutoff);
  const events = [...pruned, event];

  const fp = event.ok ? null : (event.errorFingerprint ?? 'unknown_error').trim().slice(0, 160);
  const consecutiveErrorCount =
    fp !== null && fp === state.consecutiveErrorFingerprint ? state.consecutiveErrorCount + 1 : fp !== null ? 1 : 0;

  let next: BreakerState = {
    phase: event.ok && state.phase === 'half_open' ? 'closed' : state.phase,
    strikes: event.ok && state.phase === 'half_open' ? 0 : state.strikes,
    openUntil: event.ok && state.phase === 'half_open' ? null : state.openUntil,
    tripReason: event.ok && state.phase === 'half_open' ? null : state.tripReason,
    events,
    consecutiveErrorFingerprint: fp,
    consecutiveErrorCount,
  };

  if (fp !== null && isBotBlockFingerprint(fp)) {
    return trip(next, event.now, 'bot_block_fingerprint', config);
  }
  if (consecutiveErrorCount >= config.identicalErrorThreshold) {
    return trip(next, event.now, 'identical_error_storm', config);
  }
  let totalBytes = 0;
  for (const e of events) totalBytes += Math.max(0, e.bytes);
  if (totalBytes > config.maxBytesPerWindow) {
    return trip(next, event.now, 'byte_budget_storm', config);
  }
  if (events.length > config.maxCallsPerWindow) {
    return trip(next, event.now, 'call_rate_storm', config);
  }
  if (detectRegularCadenceLoop(events, config)) {
    const failedCount = events.filter((e) => !e.ok).length;
    if (failedCount >= Math.ceil(config.loopMinSamples / 2) || totalBytes > config.maxBytesPerWindow / 4) {
      next = trip(next, event.now, 'regular_cadence_loop', config);
    }
  }
  return next;
}
