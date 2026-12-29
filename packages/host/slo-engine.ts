// Multi-window, multi-burn-rate alerting for an error budget (the method in Google's SRE Workbook, "Alerting on SLOs").
// Burn rate 1 spends the whole budget in exactly the SLO period. A rule fires only when BOTH its windows burn at `factor`: the long one
// proves real budget is gone, the short one proves it is still going. A one-minute blip fails the first; a finished outage fails the second.
// Pure: the caller passes the time and the counts.

const MINUTE = 60_000;

export type SloSeverity = 'page' | 'ticket';
/** What happened from `atMs` until the next sample. Counts, not rates: a quiet minute must not weigh as much as a busy one. */
export interface SloSample { readonly atMs: number; readonly total: number; readonly bad: number }
export interface BurnRule {
  readonly id: string;
  readonly shortMs: number;
  readonly longMs: number;
  readonly factor: number;
  readonly severity: SloSeverity;
}
export interface SloSpec {
  readonly id: string;
  /** The share of events that must be good, strictly between 0 and 1: 0.999. */
  readonly objective: number;
  /** Default: `DEFAULT_BURN_RULES`. */
  readonly rules?: readonly BurnRule[];
  /** Fewer events than this in the long window is `no-data`, never `ok`. Default 1. */
  readonly minEvents?: number;
}
export interface BurnVerdict {
  readonly rule: string;
  readonly severity: SloSeverity;
  readonly factor: number;
  readonly burnShort: number;
  readonly burnLong: number;
  readonly firing: boolean;
}
export interface SloVerdict {
  readonly id: string;
  /** The worst rule that fires; `no-data` when nothing fires and too little was seen to call it healthy. */
  readonly status: 'ok' | 'no-data' | SloSeverity;
  readonly burns: readonly BurnVerdict[];
}

/** For a 30-day SLO: 2% of the budget gone in an hour, or 5% in six hours. */
export const DEFAULT_BURN_RULES: readonly BurnRule[] = [
  { id: 'fast', shortMs: 5 * MINUTE, longMs: 60 * MINUTE, factor: 14.4, severity: 'page' },
  { id: 'slow', shortMs: 30 * MINUTE, longMs: 360 * MINUTE, factor: 6, severity: 'page' },
];

export class SloInputError extends Error {
  override readonly name = 'SloInputError';
}
const need = (ok: boolean, what: string): void => { if (!ok) throw new SloInputError(what); };

function checkRule(rule: BurnRule): void {
  need(Number.isFinite(rule.longMs) && rule.shortMs > 0 && rule.shortMs < rule.longMs, `rule ${rule.id}: need 0 < shortMs < longMs`);
  need(Number.isFinite(rule.factor) && rule.factor > 0, `rule ${rule.id}: factor must be above 0`);
}

function checkSample(sample: SloSample): void {
  const { atMs, total, bad } = sample;
  need(Number.isFinite(atMs) && Number.isFinite(total) && bad >= 0 && bad <= total, `sample at ${atMs}: need 0 <= bad <= total`);
}

interface Counts { readonly total: number; readonly bad: number }
function countSince(samples: readonly SloSample[], afterMs: number, nowMs: number): Counts {
  let total = 0, bad = 0;
  for (const s of samples) {
    if (s.atMs <= afterMs || s.atMs > nowMs) continue;
    total += s.total;
    bad += s.bad;
  }
  return { total, bad };
}

/** Judge one SLO at `nowMs`. Samples may come in any order; one from the future is ignored. Throws SloInputError on nonsense. */
export function evaluateSlo(spec: SloSpec, samples: readonly SloSample[], nowMs: number): SloVerdict {
  const rules = spec.rules ?? DEFAULT_BURN_RULES;
  need(spec.objective > 0 && spec.objective < 1, `${spec.id}: objective must be between 0 and 1, such as 0.999`);
  need(Number.isFinite(nowMs), `${spec.id}: nowMs must be a time`);
  need(rules.length > 0, `${spec.id}: at least one burn rule`);
  for (const rule of rules) checkRule(rule);
  for (const sample of samples) checkSample(sample);

  const budget = 1 - spec.objective;
  const minEvents = Math.max(1, spec.minEvents ?? 1);
  const firstMs = samples.reduce((first, s) => Math.min(first, s.atMs), nowMs);
  const burn = ({ total, bad }: Counts): number => (total === 0 ? 0 : bad / total / budget);
  let thin = false;
  const burns = rules.map((rule): BurnVerdict => {
    const long = countSince(samples, nowMs - rule.longMs, nowMs);
    const enough = long.total >= minEvents;
    if (!enough) thin = true;
    // A service seen for one minute has not burned an hour of budget: time before the first sample counts as clean.
    const seen = Math.min(1, (nowMs - firstMs) / rule.longMs);
    const burnLong = burn(long) * seen;
    const burnShort = burn(countSince(samples, nowMs - rule.shortMs, nowMs));
    const firing = enough && burnLong >= rule.factor && burnShort >= rule.factor;
    return { rule: rule.id, severity: rule.severity, factor: rule.factor, burnShort, burnLong, firing };
  });
  const firing = burns.filter((b) => b.firing);
  if (firing.some((b) => b.severity === 'page')) return { id: spec.id, status: 'page', burns };
  if (firing.length > 0) return { id: spec.id, status: 'ticket', burns };
  return { id: spec.id, status: thin ? 'no-data' : 'ok', burns };
}
