// LLM-judge calibration gate. NatWest lesson: a judge with 0.97 self-consistency had 0.04 correlation with humans.
// Self-consistency is reported and is NEVER sufficient: the gate is agreement with human labels.
//
// FABLE-2 bar (replaces v0.2's kappa >= 0.80 on n >= 20): at n = 20 a kappa of 0.8 has SE about 0.13 and a 95% interval of
// roughly [0.54, 1.0]; a lower bound of 0.8 needs kappa >= 0.90 on n >= 73. The receipt binds the judge model id and prompt hash.
import { jsonOrLines } from './json-lines.ts';

const DEFAULTS = { minSamples: 73, minKappa: 0.9, minMcc: 0.9, minKappaLowerBound: 0.8 } as const;
export type Thresholds = { -readonly [K in keyof typeof DEFAULTS]: number };

export interface Pair { id?: string; humanPass: boolean; judgePass: boolean; judgeRun2Pass?: boolean }
export interface PairsFile { judgeModel: string; promptHash: string; pairs: Pair[] }

export function parsePairs(text: string): PairsFile {
  const t = text.trim();
  if (!t) throw new Error('pairs file is empty');
  const j: unknown = jsonOrLines(t);
  const o = (Array.isArray(j) ? { pairs: j } : j) as { judgeModel?: unknown; promptHash?: unknown; pairs?: unknown };
  if (!Array.isArray(o.pairs)) throw new Error('pairs must be an array (or { judgeModel, promptHash, pairs: [...] })');
  const ids = new Set<string>();
  for (const [i, r] of (o.pairs as Record<string, unknown>[]).entries()) {
    if (typeof r !== 'object' || r === null) throw new Error(`pair ${i + 1}: not an object`);
    if (typeof r['humanPass'] !== 'boolean' || typeof r['judgePass'] !== 'boolean') throw new Error(`pair ${i + 1}: humanPass and judgePass must be booleans`);
    if ('judgeRun2Pass' in r && typeof r['judgeRun2Pass'] !== 'boolean') throw new Error(`pair ${i + 1}: judgeRun2Pass must be boolean`);
    if (typeof r['id'] === 'string') { if (ids.has(r['id'])) throw new Error(`duplicate id ${r['id']}`); ids.add(r['id']); }
  }
  return {
    judgeModel: typeof o.judgeModel === 'string' ? o.judgeModel : '',
    promptHash: typeof o.promptHash === 'string' ? o.promptHash : '',
    pairs: o.pairs as Pair[],
  };
}

const r4 = (x: number | null): number | null => (x === null ? null : Math.round(x * 10000) / 10000);

export interface Metrics {
  n: number; tp: number; fp: number; fn: number; tn: number;
  precision: number | null; recall: number | null; f1: number | null;
  agreement: number | null; mcc: number | null; kappa: number | null;
  kappaSe: number | null; kappaLowerBound: number | null;
  selfConsistency: number | null; selfConsistencyN: number;
}

export function metrics(rows: readonly Pair[]): Metrics {
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  for (const r of rows) { if (r.judgePass && r.humanPass) tp++; else if (r.judgePass) fp++; else if (r.humanPass) fn++; else tn++; }
  const n = rows.length;
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  const po = n ? (tp + tn) / n : null;
  const denom = Math.sqrt((tp + fp) * (tp + fn) * (tn + fp) * (tn + fn));
  const mcc = denom ? (tp * tn - fp * fn) / denom : null;
  const pe = n ? ((tp + fp) * (tp + fn) + (fn + tn) * (fp + tn)) / (n * n) : null;
  const kappa = po !== null && pe !== null && pe < 1 ? (po - pe) / (1 - pe) : null;
  // Large-sample standard error of Cohen's kappa under the null-ish simplification SE = sqrt(po(1-po) / (n (1-pe)^2)).
  const kappaSe = po !== null && pe !== null && pe < 1 && n ? Math.sqrt((po * (1 - po)) / (n * (1 - pe) ** 2)) : null;
  const kappaLowerBound = kappa !== null && kappaSe !== null ? kappa - 1.96 * kappaSe : null;
  const withRun2 = rows.filter((r) => typeof r.judgeRun2Pass === 'boolean');
  const selfConsistency = withRun2.length ? withRun2.filter((r) => r.judgePass === r.judgeRun2Pass).length / withRun2.length : null;
  return {
    n, tp, fp, fn, tn, precision: r4(precision), recall: r4(recall), f1: r4(f1), agreement: r4(po), mcc: r4(mcc),
    kappa: r4(kappa), kappaSe: r4(kappaSe), kappaLowerBound: r4(kappaLowerBound),
    selfConsistency: r4(selfConsistency), selfConsistencyN: withRun2.length,
  };
}

export interface Calibration { accepted: boolean; thresholds: Thresholds; metrics: Metrics; judgeModel: string; promptHash: string; reasons: string[] }

export function calibrate(file: PairsFile, thresholds: Partial<Thresholds> = {}): Calibration {
  const t: Thresholds = { ...DEFAULTS, ...thresholds };
  const m = metrics(file.pairs);
  const reasons: string[] = [];
  if (m.n < t.minSamples) reasons.push(`only ${m.n} labelled pair(s); need >= ${t.minSamples} (a lower bound of 0.8 needs kappa >= 0.90 on n >= 73)`);
  if (m.kappa === null) reasons.push('kappa undefined (a rater that never varies has nothing to agree on)');
  else if (m.kappa < t.minKappa) reasons.push(`kappa ${m.kappa} < ${t.minKappa}`);
  if (m.mcc === null) reasons.push('MCC undefined (a rater that never varies has no correlation with humans)');
  else if (m.mcc < t.minMcc) reasons.push(`MCC ${m.mcc} < ${t.minMcc}`);
  if (m.kappaLowerBound !== null && m.kappaLowerBound < t.minKappaLowerBound) {
    reasons.push(`95% kappa lower bound ${m.kappaLowerBound} < ${t.minKappaLowerBound}`);
  }
  if (!file.judgeModel.trim()) reasons.push('receipt does not bind the judge model id (judgeModel)');
  if (!file.promptHash.trim()) reasons.push('receipt does not bind the judge prompt hash (promptHash)');
  if (reasons.length && m.selfConsistency !== null && m.selfConsistency >= 0.9) {
    reasons.push(
      `self-consistency ${m.selfConsistency} is high but proves nothing: `
      + 'a judge can be consistently wrong (NatWest: 0.97 self-consistency, 0.04 human correlation)',
    );
  }
  return { accepted: reasons.length === 0, thresholds: t, metrics: m, judgeModel: file.judgeModel, promptHash: file.promptHash, reasons };
}
