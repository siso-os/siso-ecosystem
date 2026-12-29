// A spending breaker for cloud, compute and data egress. It answers OK, WARN, THROTTLE or HARD_STOP from the same readings
// every time, trips before the cap is crossed, and treats readings it cannot trust as a reason to stop, not to carry on.
import { checkMoney, sumMinor } from './finding.ts';
import type { Money } from './finding.ts';

export type BudgetLevel = 'OK' | 'WARN' | 'THROTTLE' | 'HARD_STOP';
export interface BudgetPolicy {
  /** The most this period may cost. */
  readonly capMinor: number;
  readonly currency: string;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  /** Shares of the cap, in basis points: 8000 is 80%. */
  readonly warnBps: number;
  readonly throttleBps: number;
  /** Shares of the spend that may be egress, in basis points. */
  readonly egressWarnBps: number;
  readonly egressThrottleBps: number;
  /** Egress share is not judged below this spend, where one download would swing it. */
  readonly egressFloorMinor: number;
  /** The recent stretch the burn rate is measured over. */
  readonly burnWindowMs: number;
  /** How long a stop takes to bite. Spend that would land in that time counts as already spent. */
  readonly reactionMs: number;
  /** Readings older than this are not trusted. */
  readonly maxMeterAgeMs: number;
}
export interface SpendReading extends Money {
  readonly atMs: number;
  readonly kind: 'compute' | 'egress' | 'storage' | 'model' | 'other';
}
export interface BudgetReason {
  readonly code: string;
  readonly level: BudgetLevel;
  readonly message: string;
}
export interface BudgetReport {
  readonly level: BudgetLevel;
  readonly reasons: readonly BudgetReason[];
  readonly spentMinor: number;
  readonly burnMinorPerHour: number;
  /** The share of spend that is egress, in percent with two decimals. */
  readonly egress_pct: number;
  /** Spend at the end of the period if the burn rate holds. */
  readonly projectedMinor: number;
  /** When the cap is reached at this rate, or null when it is not reached in this period. */
  readonly exhaustedAtMs: number | null;
}

const RANK: Readonly<Record<BudgetLevel, number>> = { OK: 0, WARN: 1, THROTTLE: 2, HARD_STOP: 3 };
const HOUR = 3_600_000,
  WHOLE = 10_000;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

function policyProblem(p: BudgetPolicy): string | null {
  const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
  const money = checkMoney({ amountMinor: p.capMinor, currency: p.currency }, 'policy')[0];
  if (money !== undefined) return money.message;
  if (!Object.values({ ...p, currency: 0 }).every(whole)) return 'every limit must be a whole number from 0';
  if (p.capMinor === 0) return 'the cap is 0';
  if (p.periodEndMs <= p.periodStartMs) return 'the period ends before it starts';
  if (!(p.warnBps < p.throttleBps && p.throttleBps < WHOLE)) return 'warnBps must be under throttleBps, and both under 10000';
  if (!(p.egressWarnBps < p.egressThrottleBps && p.egressThrottleBps <= WHOLE))
    return 'egressWarnBps must be under egressThrottleBps, up to 10000';
  if (p.burnWindowMs === 0 || p.maxMeterAgeMs === 0) return 'burnWindowMs and maxMeterAgeMs must be over 0';
  return null;
}

/**
 * Judges the period so far. `previous` is the last level: a HARD_STOP stays until a new period or a person clears it.
 * `reservedMinor` is spend already promised, such as running jobs, that has no reading yet.
 */
export function evaluateBudget(
  policy: BudgetPolicy,
  readings: readonly SpendReading[],
  nowMs: number,
  options: { readonly previous?: BudgetLevel; readonly reservedMinor?: number } = {},
): BudgetReport {
  const reasons: BudgetReason[] = [],
    add = (level: BudgetLevel, code: string, message: string): void => {
      reasons.push({ code, level, message });
    };
  const stop = (code: string, message: string): BudgetReport => ({
    level: 'HARD_STOP',
    reasons: [{ code, level: 'HARD_STOP', message }],
    spentMinor: 0,
    burnMinorPerHour: 0,
    egress_pct: 0,
    projectedMinor: 0,
    exhaustedAtMs: null,
  });
  const problem = policyProblem(policy),
    reserved = options.reservedMinor ?? 0;
  if (problem !== null) return stop('budget/bad-policy', problem);
  if (!Number.isSafeInteger(nowMs) || nowMs < policy.periodStartMs || nowMs >= policy.periodEndMs)
    return stop('budget/wrong-period', "now is outside this budget's period");
  if (!Number.isSafeInteger(reserved) || reserved < 0) return stop('budget/bad-reading', 'reservedMinor is not a whole number from 0');
  for (const [i, r] of readings.entries()) {
    const bad = checkMoney(r, `readings[${i}]`)[0];
    if (bad !== undefined) return stop('budget/bad-reading', `reading ${i}: ${bad.message}`);
    if (r.amountMinor < 0) return stop('budget/bad-reading', `reading ${i} is below zero; apply credits to the cap instead`);
    if (r.currency !== policy.currency)
      return stop('budget/mixed-currency', `reading ${i} is in ${r.currency}, the budget in ${policy.currency}`);
    if (!Number.isSafeInteger(r.atMs) || r.atMs > nowMs) return stop('budget/bad-reading', `reading ${i} has a time after now`);
  }
  const mine = readings.filter((r) => r.atMs >= policy.periodStartMs),
    cap = BigInt(policy.capMinor);
  const spent = sumMinor(mine.map((r) => r.amountMinor)),
    committed = spent + BigInt(reserved);
  const windowMs = BigInt(Math.max(1, Math.min(policy.burnWindowMs, nowMs - policy.periodStartMs)));
  const burned = sumMinor(mine.filter((r) => r.atMs > nowMs - policy.burnWindowMs).map((r) => r.amountMinor));
  // Rounded up everywhere, so rounding can only trip the breaker early.
  const over = (ms: number): bigint => ceilDiv(burned * BigInt(ms), windowMs);
  const projected = committed + over(policy.periodEndMs - nowMs),
    left = cap - committed;
  const hitsInMs = burned > 0n && left > 0n ? ceilDiv(left * windowMs, burned) : null;
  const exhaustedAt = left <= 0n ? BigInt(nowMs) : hitsInMs === null ? null : BigInt(nowMs) + hitsInMs;
  const egress = sumMinor(mine.filter((r) => r.kind === 'egress').map((r) => r.amountMinor)),
    egressBps = spent === 0n ? 0 : Number((egress * BigInt(WHOLE)) / spent);

  if (options.previous === 'HARD_STOP') add('HARD_STOP', 'budget/latched', 'it was stopped before in this period; a person must clear it');
  if (committed >= cap) add('HARD_STOP', 'budget/cap-reached', 'the cap is spent or promised');
  else if (committed + over(policy.reactionMs) >= cap)
    add('HARD_STOP', 'budget/cap-within-reaction', 'at this rate the cap is crossed before a stop takes effect');
  const reached = (bps: number): boolean => committed * BigInt(WHOLE) >= cap * BigInt(bps);
  if (reached(policy.throttleBps)) add('THROTTLE', 'budget/spend', `spend is past ${policy.throttleBps / 100}% of the cap`);
  else if (reached(policy.warnBps)) add('WARN', 'budget/spend', `spend is past ${policy.warnBps / 100}% of the cap`);
  // Reaching the cap in the first half of what is left is urgent; later than that leaves time to act.
  if (committed < cap && projected >= cap && hitsInMs !== null)
    add(
      hitsInMs * 2n < BigInt(policy.periodEndMs - nowMs) ? 'THROTTLE' : 'WARN',
      'budget/burn-rate',
      'at this rate the cap is reached before the period ends',
    );
  if (spent >= BigInt(policy.egressFloorMinor)) {
    if (egressBps >= policy.egressThrottleBps) add('THROTTLE', 'budget/egress-share', `egress is ${egressBps / 100}% of spend`);
    else if (egressBps >= policy.egressWarnBps) add('WARN', 'budget/egress-share', `egress is ${egressBps / 100}% of spend`);
  }
  const lastMs = readings.reduce((m, r) => Math.max(m, r.atMs), policy.periodStartMs);
  if (nowMs - lastMs > policy.maxMeterAgeMs)
    add('THROTTLE', 'budget/stale-meter', 'the newest reading is too old, so real spend is unknown');

  const level = reasons.reduce<BudgetLevel>((worst, r) => (RANK[r.level] > RANK[worst] ? r.level : worst), 'OK');
  return {
    level,
    reasons: reasons.toSorted((a, b) => RANK[b.level] - RANK[a.level]),
    spentMinor: Number(spent),
    burnMinorPerHour: Number(over(HOUR)),
    egress_pct: egressBps / 100,
    projectedMinor: Number(projected),
    exhaustedAtMs: exhaustedAt !== null && exhaustedAt < BigInt(policy.periodEndMs) ? Number(exhaustedAt) : null,
  };
}
