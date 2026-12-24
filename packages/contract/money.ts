// Integer-only money arithmetic over branded Cents.
import { invariant } from './assert.ts';
import { MAX_CENTS, oneZero } from './parse.ts';
import type { Cents } from './brand.ts';

function checked(value: number, op: string): Cents {
  invariant(Number.isSafeInteger(value), `cents ${op}: result ${value} is not an integer`);
  invariant(Math.abs(value) <= MAX_CENTS, `cents ${op}: result ${value} exceeds ${MAX_CENTS}`);
  return oneZero(value) as Cents;
}

export const ZERO_CENTS = 0 as Cents;
export const addCents = (a: Cents, b: Cents): Cents => checked(a + b, 'add');
export const subCents = (a: Cents, b: Cents): Cents => checked(a - b, 'sub');
export const sumCents = (values: readonly Cents[]): Cents => values.reduce(addCents, ZERO_CENTS);

/**
 * Splits `total` into integer shares by basis-point weights; the remainder goes to the
 * largest shares first so the parts always sum to `total` exactly. That is not rounding half up and not
 * the largest remainder: 1002 at 70/30 is 702/300 here and 701/301 by both of those. Where one side's
 * share is agreed as a rounded percentage, round that share and give the other side the rest.
 */
export function splitCents(total: Cents, weightsBps: readonly number[]): Cents[] {
  invariant(weightsBps.length > 0, 'splitCents: at least one weight');
  invariant(weightsBps.every((w) => Number.isSafeInteger(w) && w >= 0), 'splitCents: weights are non-negative integers');
  const weightSum = weightsBps.reduce((sum, w) => sum + BigInt(w), 0n);
  invariant(weightSum > 0n, 'splitCents: weights sum to more than zero');
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  // The product and weight sum can exceed the safe integer range. Only the quotient is bounded by abs.
  const magnitude = BigInt(abs);
  const floors = weightsBps.map((w) => Number((magnitude * BigInt(w)) / weightSum));
  let remainder = abs - floors.reduce((a, b) => a + b, 0);
  const order = weightsBps.map((w, i) => ({ w, i })).toSorted((a, b) => b.w - a.w || a.i - b.i);
  for (const { i } of order) {
    if (remainder === 0) break;
    floors[i] = (floors[i] ?? 0) + 1;
    remainder--;
  }
  return floors.map((f) => checked(sign * f, 'split'));
}
