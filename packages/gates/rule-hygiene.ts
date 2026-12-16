// Tricorder-style Rule Hygiene Reaper: derives rule health verdicts from raw fire/suppression events.
// Demotes noisy rules (>10% suppression rate with >=5 observations) and reaps idle rules (>90d un-fired).
import { readFileSync } from 'node:fs';
import { parseJson } from '../contract/contract.api.ts';

export type RuleEventKind = 'fire' | 'suppress' | 'fix';

export interface RuleEvent {
  readonly ruleId: string;
  readonly kind: RuleEventKind;
  readonly tsMs: number;
}

export type RuleVerdict = 'HEALTHY' | 'DEMOTE_NOISY' | 'REAP_IDLE';

export interface RuleHealth {
  readonly ruleId: string;
  readonly fired: number;
  readonly suppressed: number;
  readonly fixed: number;
  readonly suppressionRate: number;
  readonly daysSinceLastFire: number;
  readonly verdict: RuleVerdict;
  readonly reason: string;
}

export interface HygienePolicy {
  readonly maxSuppressionRate?: number;
  readonly minObservations?: number;
  readonly maxIdleDays?: number;
}

export interface HygieneReport {
  readonly schema: 'siso.rule-hygiene/1';
  readonly evaluatedAtMs: number;
  readonly totalRules: number;
  readonly healthy: number;
  readonly demoteNoisy: readonly RuleHealth[];
  readonly reapIdle: readonly RuleHealth[];
  readonly rules: readonly RuleHealth[];
}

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
    if (kind !== 'fire' && kind !== 'suppress' && kind !== 'fix') throw new Error(`INVALID_EVENT: bad kind for ${ruleId}`);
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
  const maxSupp = policy.maxSuppressionRate ?? 0.1;
  const minObs = policy.minObservations ?? 5;
  const maxIdle = policy.maxIdleDays ?? 90;

  const stats = new Map<string, { fired: number; suppressed: number; fixed: number; lastFireMs: number }>();
  for (const id of registeredRuleIds) stats.set(id, { fired: 0, suppressed: 0, fixed: 0, lastFireMs: 0 });
  for (const ev of events) {
    const cur = stats.get(ev.ruleId) ?? { fired: 0, suppressed: 0, fixed: 0, lastFireMs: 0 };
    if (ev.kind === 'fire') {
      cur.fired += 1;
      if (ev.tsMs > cur.lastFireMs) cur.lastFireMs = ev.tsMs;
    } else if (ev.kind === 'suppress') {
      cur.suppressed += 1;
    } else {
      cur.fixed += 1;
      if (ev.tsMs > cur.lastFireMs) cur.lastFireMs = ev.tsMs;
    }
    stats.set(ev.ruleId, cur);
  }

  const rules: RuleHealth[] = [];
  for (const [ruleId, s] of [...stats.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const denom = s.fired + s.suppressed;
    const suppressionRate = denom > 0 ? Number((s.suppressed / denom).toFixed(4)) : 0;
    const daysSinceLastFire = s.lastFireMs > 0 ? Number(((nowMs - s.lastFireMs) / MS_PER_DAY).toFixed(1)) : Number.POSITIVE_INFINITY;
    let verdict: RuleVerdict = 'HEALTHY';
    let reason = 'within noise and activity thresholds';
    if (denom >= minObs && suppressionRate > maxSupp) {
      verdict = 'DEMOTE_NOISY';
      reason = `suppression rate ${(suppressionRate * 100).toFixed(1)}% exceeds ${(maxSupp * 100).toFixed(0)}% over ${denom} events`;
    } else if (daysSinceLastFire > maxIdle) {
      verdict = 'REAP_IDLE';
      reason = s.lastFireMs === 0 ? `never fired in >${maxIdle}d window` : `idle ${daysSinceLastFire}d (> ${maxIdle}d)`;
    }
    rules.push({ ruleId, fired: s.fired, suppressed: s.suppressed, fixed: s.fixed, suppressionRate, daysSinceLastFire, verdict, reason });
  }

  const demoteNoisy = rules.filter((r) => r.verdict === 'DEMOTE_NOISY');
  const reapIdle = rules.filter((r) => r.verdict === 'REAP_IDLE');
  return {
    schema: 'siso.rule-hygiene/1',
    evaluatedAtMs: nowMs,
    totalRules: rules.length,
    healthy: rules.length - demoteNoisy.length - reapIdle.length,
    demoteNoisy,
    reapIdle,
    rules,
  };
}

export function evaluateLedgerFile(registeredRuleIds: readonly string[], ledgerPath: string, nowMs: number, policy?: HygienePolicy): HygieneReport {
  return evaluateRuleHygiene(registeredRuleIds, parseLedger(readFileSync(ledgerPath, 'utf8')), nowMs, policy);
}
