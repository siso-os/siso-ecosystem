// SPDX-License-Identifier: MIT
// Splitting cents by the method of Hamilton, answered by the proved core (packages/formal/money-core) as money.wasm. This file only lays out the
// question and reads the answer; the rule stands in formal/money-core/src/main.rt alone.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';
import { provedCore } from './bounded.ts';
import { MAX_CENTS, must, parseCents } from './parse.ts';
import type { Cents } from './brand.ts';

/** A core never gives back the room of an answer. So a server that asks for months takes a fresh one, once this many bytes went through it. */
const MOST_BYTES = 4 * 1024 * 1024;

/** `provedCore` of bounded.ts, the one way to ask a core, for a caller that never stops asking. */
export function lastingCore(name: 'money' | 'policy-rls'): (question: Uint8Array) => Uint8Array {
  const fresh = (): ((question: Uint8Array) => Uint8Array) =>
    provedCore(() => readFileSync(join(import.meta.dirname, `../formal/${name}-core/${name}.wasm`)));
  let ask = fresh(), through = 0;
  return (question) => {
    if (through > MOST_BYTES) [ask, through] = [fresh(), 0];
    const said = ask(question);
    through += question.length + said.length;
    return said;
  };
}

/** The core's answer in bytes (main.rt says how they are laid out). */
export const askMoneyCore = lastingCore('money');

/** One question for a split. The numbers are not looked at here: refusing is the core's work. */
export function splitQuestion(total: number, weights: readonly number[]): Uint8Array {
  const question = new Uint8Array(9 + 8 * weights.length), view = new DataView(question.buffer);
  question[0] = 1;
  view.setBigUint64(1, BigInt(total), true);
  for (const [i, w] of weights.entries()) view.setBigUint64(9 + 8 * i, BigInt(w), true);
  return question;
}

/** The search for the largest remainder looks at every weight for every cent that is left, so a longer list would take seconds. */
const MOST_WEIGHTS = 10_000;

/**
 * Splits `total` by the weights: each share gets its whole cents, and the cents left over go one each to the largest remainders; of two that are
 * equal, to the earlier one. 1002 at 70/30 is 701/301, where `splitCents` gives 702/300. A negative total is the split of its amount, negated.
 */
export function splitHamilton(total: Cents, weights: readonly number[]): Cents[] {
  invariant(weights.length > 0 && weights.length <= MOST_WEIGHTS, `splitHamilton: 1 to ${MOST_WEIGHTS} weights`);
  invariant(weights.every((w) => Number.isSafeInteger(w) && w >= 0), 'splitHamilton: weights are non-negative integers');
  invariant(Number.isSafeInteger(total) && Math.abs(total) <= MAX_CENTS, `splitHamilton: the total is whole cents, at most ${MAX_CENTS}`);
  const said = askMoneyCore(splitQuestion(Math.abs(total), weights)), view = new DataView(said.buffer);
  invariant(said[0] === 1, 'splitHamilton: the weights sum to more than zero and to a safe integer');
  return weights.map((_, i) => must(parseCents(Math.sign(total) * Number(view.getBigUint64(1 + 8 * i, true)))));
}

/** ISO 4217 numbers of the currencies that the core knows. */
const CURRENCIES = { JPY: 392, USD: 840, EUR: 978, GBP: 826, KWD: 414 } as const;
export type KnownCurrency = keyof typeof CURRENCIES;

/** How many digits the currency has after the point: 0 for the yen, 3 for the Kuwaiti dinar. */
export function minorUnitExponent(currency: KnownCurrency): number {
  const iso = CURRENCIES[currency];
  const digits = askMoneyCore(Uint8Array.of(0, iso % 256, Math.floor(iso / 256)))[0];
  invariant(digits !== undefined && digits !== 255, `minorUnitExponent: ${currency} is not a currency that the core knows`);
  return digits;
}
