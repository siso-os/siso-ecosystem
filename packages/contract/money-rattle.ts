// SPDX-License-Identifier: MIT
// Splitting cents by the method of Hamilton, answered by the proved core (packages/formal/money-core) as money.wasm. This file only lays out the
// question and reads the answer; the rule stands in formal/money-core/src/main.rt alone.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';
import { MAX_CENTS, must, parseCents } from './parse.ts';
import { isRecord } from './strict-json.ts';
import type { Cents } from './brand.ts';

interface Core {
  readonly memory: { readonly buffer: ArrayBuffer };
  room(n: number): number;
  ask(at: number, n: number): bigint;
}
interface Wasm {
  readonly Module: new (bytes: Uint8Array) => unknown;
  readonly Instance: new (module: unknown, imports: Readonly<Record<string, never>>) => { readonly exports: unknown };
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isCore = (x: unknown): x is Core =>
  isRecord(x) && typeof x['room'] === 'function' && typeof x['ask'] === 'function' && isRecord(x['memory']);

/** A core never gives back the room of an answer. So a server that asks for months takes a fresh one, once it holds this much. */
const MOST_BYTES = 16 * 1024 * 1024;

/** The rule of a proved core that formal/wasm-core.sh compiled: a question in bytes, the answer in bytes. It is read at the first question. */
export function provedCore(name: 'money' | 'policy-rls'): (question: Uint8Array) => Uint8Array {
  let core: Core | undefined;
  const load = (): Core => {
    const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
    if (!isWasm(wasm)) throw new Error(`${name}: this Node has no WebAssembly`);
    const { exports } = new wasm.Instance(new wasm.Module(readFileSync(join(import.meta.dirname, `../formal/${name}-core/${name}.wasm`))), {});
    if (!isCore(exports)) throw new Error(`${name}: ${name}.wasm is not a core`);
    return exports;
  };
  return (question) => {
    if (core === undefined || core.memory.buffer.byteLength > MOST_BYTES) core = load();
    const at = core.room(question.length);
    new Uint8Array(core.memory.buffer, at, question.length).set(question);
    const said = core.ask(at, question.length);
    return new Uint8Array(core.memory.buffer, Number(said >> 32n), Number(said & 0xffffffffn)).slice();
  };
}

/** The core's answer in bytes (main.rt says how they are laid out). */
export const askMoneyCore = provedCore('money');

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
