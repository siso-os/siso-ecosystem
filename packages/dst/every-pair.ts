// everyPair: a rule of two whole numbers (an amount and a rate, a rate and hours) tried on EVERY pair in range against a second
// version of the same rule, written another way. Random cases miss a bug that needs one rate or one amount; inside its range this
// cannot. Tens of millions of cheap pairs a second, so 0..$100 at every hundredth of a percent is a few seconds.
// Past the range it tries only the values you add with `edges`: a pass says nothing about the amounts in between.
import { requireRuns } from '../contract/contract.api.ts';

export type Rule = (a: number, b: number) => number;
export interface EveryPairResult {
  readonly cases: number;
  readonly broken: number;
  /** The first pair the two versions disagree on, and each one's answer ('refused' when it threw), or null when they never do. */
  readonly first: { readonly a: number; readonly b: number; readonly got: number | 'refused'; readonly want: number | 'refused' } | null;
}

/** Every whole number from `lo` to `hi`, both included. */
export const whole = (lo: number, hi: number): number[] => Array.from({ length: Math.max(0, hi - lo + 1) }, (_, i) => lo + i);

/** Each power of two up to `max` with its neighbours, and `max`: where 32-bit and 53-bit arithmetic breaks. */
export function edges(max: number): number[] {
  const out = new Set([max]);
  for (let p = 1; p <= max; p *= 2) for (const v of [p - 1, p, p + 1]) if (v <= max) out.add(v);
  return [...out].toSorted((x, y) => x - y);
}

const answer = (rule: Rule, a: number, b: number): number | 'refused' => {
  try { return rule(a, b); } catch { return 'refused'; }
};

export function everyPair(as: readonly number[], bs: readonly number[], rule: Rule, referee: Rule): EveryPairResult {
  requireRuns('everyPair pairs', as.length * bs.length);
  let broken = 0;
  let first: EveryPairResult['first'] = null;
  for (const a of as) {
    for (const b of bs) {
      const got = answer(rule, a, b);
      const want = answer(referee, a, b);
      if (Object.is(got, want)) continue;
      broken++;
      first ??= { a, b, got, want };
    }
  }
  return { cases: as.length * bs.length, broken, first };
}
