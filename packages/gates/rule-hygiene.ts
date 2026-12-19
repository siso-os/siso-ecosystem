// Tricorder-style Rule Hygiene Reaper: derives rule health verdicts from raw fire/fix/suppress/ignore events.
// The effective false-positive rate is (suppressed + ignored) / (fixed + suppressed + ignored): a finding nobody acted
// on is an effective false positive, as in Tricorder. Raw `fire` events track activity (lastFireMs) only and never dilute
// the denominator. With no `ignore` events it is exactly Tricorder's suppressed / (fixed + suppressed). Thresholds
// compare the unrounded rate; the 4-decimal effectiveFpRate is for display.
//   Tier 1  >= minObservations responses and FP > disableRate (25%)  -> DISABLE
//           FP >= probationRate (10%)                                  -> PROBATION
//           un-fired for > maxIdleDays (90)                            -> REAP_IDLE
//   Tier 0  (secret/, money/, security/, roles/, migrations/, locks/, workflow/, formal/, live/, proof/, plus
//           policy.tier0RuleIds / policy.isTier0) is never reaped and never auto-disabled: a high FP rate stays
//           HEALTHY with a manual-review note, because a silent safety rule is worse than a noisy one.
import { readFileSync } from 'node:fs';
import { parseJson } from '../contract/contract.api.ts';

export type RuleEventKind = 'fire' | 'suppress' | 'fix' | 'ignore';

export interface RuleEvent {
  readonly ruleId: string;
  readonly kind: RuleEventKind;
  readonly tsMs: number;
}

/** `DEMOTE_NOISY` is kept in the union for readers of older reports; new reports emit PROBATION or DISABLE. */
export type RuleVerdict = 'HEALTHY' | 'DEMOTE_NOISY' | 'PROBATION' | 'DISABLE' | 'REAP_IDLE';

export interface RuleHealth {
  readonly ruleId: string;
  readonly tier: 0 | 1;
  readonly fired: number;
  readonly suppressed: number;
  readonly fixed: number;
  readonly ignored: number;
  /** (suppressed + ignored) / (fixed + suppressed + ignored), 4 decimals; 0 with no responses. */
  readonly effectiveFpRate: number;
  /** Same value as effectiveFpRate, kept for API compatibility. */
  readonly suppressionRate: number;
  readonly daysSinceLastFire: number;
  readonly verdict: RuleVerdict;
  readonly reason: string;
}

export interface HygienePolicy {
  /** Legacy name of probationRate. */
  readonly maxSuppressionRate?: number;
  readonly probationRate?: number;
  readonly disableRate?: number;
  readonly minObservations?: number;
  readonly maxIdleDays?: number;
  /** Extra Tier-0 rule ids, beyond TIER0_PREFIXES. */
  readonly tier0RuleIds?: readonly string[];
  /** Extra Tier-0 predicate, beyond TIER0_PREFIXES and tier0RuleIds. */
  readonly isTier0?: (ruleId: string) => boolean;
}

export interface HygieneReport {
  readonly schema: 'siso.rule-hygiene/1';
  readonly evaluatedAtMs: number;
  readonly totalRules: number;
  readonly healthy: number;
  readonly probation: readonly RuleHealth[];
  readonly disable: readonly RuleHealth[];
  /** PROBATION and DISABLE together, kept for API compatibility. */
  readonly demoteNoisy: readonly RuleHealth[];
  readonly reapIdle: readonly RuleHealth[];
  readonly rules: readonly RuleHealth[];
}

/** Rule families that guard money, secrets, permissions, schema, the enforcement plane and LIVE: never reaped. */
export const TIER0_PREFIXES: readonly string[] = ['secret/', 'money/', 'security/', 'roles/', 'migrations/', 'locks/', 'workflow/',
  'formal/', 'live/', 'proof/'];

const MS_PER_DAY = 86_400_000;

export function parseLedger(jsonl: string): RuleEvent[] {
  const events: RuleEvent[] = [];
  for (const rawLine of jsonl.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    const obj = parseJson(line);
    if (typeof obj !== 'object' || obj === null) throw new Error(`INVALID_EVENT_LINE: ${line.slice(0, 60)}`);
    const ruleId: unknown = Reflect.get(obj, 'ruleId');
    const kind: unknown = Reflect.get(obj, 'kind');
    const tsMs: unknown = Reflect.get(obj, 'tsMs');
    if (typeof ruleId !== 'string' || ruleId === '') throw new Error('INVALID_EVENT: missing ruleId');
    if (kind !== 'fire' && kind !== 'suppress' && kind !== 'fix' && kind !== 'ignore') throw new Error(`INVALID_EVENT: bad kind for ${ruleId}`);
    if (typeof tsMs !== 'number' || !Number.isFinite(tsMs)) throw new Error(`INVALID_EVENT: bad tsMs for ${ruleId}`);
    events.push({ ruleId, kind, tsMs });
  }
  return events;
}

export function evaluateRuleHygiene(
  registeredRuleIds: readonly string[],
  events: readonly RuleEvent[],
  nowMs: number,
  policy: HygienePolicy = {},
): HygieneReport {
  const probationRate = policy.probationRate ?? policy.maxSuppressionRate ?? 0.1;
  const disableRate = policy.disableRate ?? 0.25;
  const minObs = policy.minObservations ?? 5;
  const maxIdle = policy.maxIdleDays ?? 90;
  const tier0Ids = new Set(policy.tier0RuleIds ?? []);
  const tierOf = (id: string): 0 | 1 =>
    (TIER0_PREFIXES.some((p) => id.startsWith(p)) || tier0Ids.has(id) || policy.isTier0?.(id) === true ? 0 : 1);

  type Stat = { fired: number; suppressed: number; fixed: number; ignored: number; lastFireMs: number };
  const fresh = (): Stat => ({ fired: 0, suppressed: 0, fixed: 0, ignored: 0, lastFireMs: 0 });
  const stats = new Map<string, Stat>();
  for (const id of registeredRuleIds) stats.set(id, fresh());
  for (const ev of events) {
    const cur = stats.get(ev.ruleId) ?? fresh();
    if (ev.kind === 'fire') cur.fired += 1;
    else if (ev.kind === 'suppress') cur.suppressed += 1;
    else if (ev.kind === 'fix') cur.fixed += 1;
    else cur.ignored += 1;
    // A suppression answers a finding without showing the rule is still live code; every other event does.
    if (ev.kind !== 'suppress' && ev.tsMs > cur.lastFireMs) cur.lastFireMs = ev.tsMs;
    stats.set(ev.ruleId, cur);
  }

  const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
  const rules: RuleHealth[] = [];
  for (const [ruleId, s] of [...stats.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const tier = tierOf(ruleId);
    const denom = s.fixed + s.suppressed + s.ignored;
    const rawFpRate = denom > 0 ? (s.suppressed + s.ignored) / denom : 0;
    const effectiveFpRate = Number(rawFpRate.toFixed(4));
    const daysSinceLastFire = s.lastFireMs > 0 ? Number(((nowMs - s.lastFireMs) / MS_PER_DAY).toFixed(1)) : Number.POSITIVE_INFINITY;
    const noisy = denom >= minObs && rawFpRate >= probationRate;
    let verdict: RuleVerdict = 'HEALTHY';
    let reason = 'within noise and activity thresholds';
    if (tier === 0) {
      if (noisy) reason = `Tier 0: effective FP rate ${pct(effectiveFpRate)} over ${denom} responses needs manual review (never auto-disabled)`;
      else if (daysSinceLastFire > maxIdle) reason = 'Tier 0: idle, but never reaped';
    } else if (denom >= minObs && rawFpRate > disableRate) {
      verdict = 'DISABLE';
      reason = `effective FP rate ${pct(effectiveFpRate)} exceeds ${pct(disableRate)} over ${denom} responses`;
    } else if (noisy) {
      verdict = 'PROBATION';
      reason = `effective FP rate ${pct(effectiveFpRate)} at or above ${pct(probationRate)} over ${denom} responses`;
    } else if (daysSinceLastFire > maxIdle) {
      verdict = 'REAP_IDLE';
      reason = s.lastFireMs === 0 ? `never fired in >${maxIdle}d window` : `idle ${daysSinceLastFire}d (> ${maxIdle}d)`;
    }
    rules.push({ ruleId, tier, fired: s.fired, suppressed: s.suppressed, fixed: s.fixed, ignored: s.ignored, effectiveFpRate,
      suppressionRate: effectiveFpRate, daysSinceLastFire, verdict, reason });
  }

  const probation = rules.filter((r) => r.verdict === 'PROBATION');
  const disable = rules.filter((r) => r.verdict === 'DISABLE');
  const reapIdle = rules.filter((r) => r.verdict === 'REAP_IDLE');
  return {
    schema: 'siso.rule-hygiene/1',
    evaluatedAtMs: nowMs,
    totalRules: rules.length,
    healthy: rules.filter((r) => r.verdict === 'HEALTHY').length,
    probation,
    disable,
    demoteNoisy: rules.filter((r) => r.verdict === 'PROBATION' || r.verdict === 'DISABLE'),
    reapIdle,
    rules,
  };
}

export function evaluateLedgerFile(registeredRuleIds: readonly string[], ledgerPath: string, nowMs: number, policy?: HygienePolicy): HygieneReport {
  return evaluateRuleHygiene(registeredRuleIds, parseLedger(readFileSync(ledgerPath, 'utf8')), nowMs, policy);
}
