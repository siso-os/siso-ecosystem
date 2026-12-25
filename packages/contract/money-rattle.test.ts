// SPDX-License-Identifier: MIT
// Catches: a split that is not the method of Hamilton, or loses a cent. money-core/ holds the rule in Rattle, proved; money.wasm is the same source
// for every machine. Here it answers as the proved program does, and as a second Hamilton written plainly with big integers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { InvariantError } from './assert.ts';
import { askMoneyCore, minorUnitExponent, splitHamilton, splitQuestion } from './money-rattle.ts';
import { splitCents } from './money.ts';
import { MAX_CENTS, must, parseCents } from './parse.ts';
import type { Cents } from './brand.ts';

/** sha256 of the proved program's answers to `questions(3000, 1)`. Where it runs (Linux x64) it is asked again. */
const PROVED = '872394700248da13965ea73be81609237cff6eb8b5db85848093437862e70e7c';
const CORE = join(import.meta.dirname, '../formal/money-core');
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(CORE, 'money-linux-x64') : null;
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT;

const cents = (n: number): Cents => must(parseCents(n));
function dice(start: number): (n: number) => number {
  let seed = start;
  return (n) => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
}
/** Small numbers, where remainders are often equal, and numbers up to the limits and past them. */
function anySplit(next: (n: number) => number): { total: number; weights: number[] } {
  const wide = next(3), n = 1 + next(8);
  const total = wide === 0 ? next(40) : wide === 1 ? next(1_000_000) : MAX_CENTS - next(1000);
  const weight = (): number => wide === 0 ? next(5) : wide === 1 ? next(10_001) : Math.floor(Number.MAX_SAFE_INTEGER / n) - next(3) * next(1_000_000);
  return { total, weights: Array.from({ length: n }, weight) };
}
const ISO = [392, 840, 978, 826, 414, 0, 393, 756, 65_535];
/** Exponents, splits, and what the core itself has to refuse: a total past the limit, weights past a safe integer, and no weight at all. */
function questions(many: number, start: number): Uint8Array[] {
  const next = dice(start), most = Number.MAX_SAFE_INTEGER;
  return [
    ...ISO.map((iso) => Uint8Array.of(0, iso % 256, Math.floor(iso / 256))),
    splitQuestion(MAX_CENTS, [1, 2]), splitQuestion(MAX_CENTS + 1, [1, 2]), splitQuestion(most, [1]),
    splitQuestion(7, [most]), splitQuestion(7, [most, 1]), splitQuestion(7, [1, most]), splitQuestion(7, []), splitQuestion(7, [0, 0]),
    ...Array.from({ length: many }, () => { const { total, weights } = anySplit(next); return splitQuestion(total, weights); }),
  ];
}
const framed = (parts: readonly Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [p.length % 256, Math.floor(p.length / 256), ...p]));
const digest = (said: Uint8Array): string => createHash('sha256').update(said).digest('hex');
function proved(program: string, asked: readonly Uint8Array[]): Uint8Array {
  const { status, stdout, error } = spawnSync(program, { input: framed(asked), maxBuffer: 64 * 1024 * 1024 });
  assert.equal(error, undefined);
  assert.equal(status, 0);
  return new Uint8Array(stdout);
}

/** The method as a book tells it: cut each part to whole cents, then a cent each by the size of what was cut, the earlier one first. */
function byTheBook(total: number, weights: readonly number[]): number[] {
  const all = weights.reduce((sum, w) => sum + BigInt(w), 0n), parts = weights.map((w) => BigInt(total) * BigInt(w));
  const shares = parts.map((p) => Number(p / all)), over = total - shares.reduce((a, b) => a + b, 0);
  const cut = parts.map((p, i) => ({ i, rest: p % all })).toSorted((a, b) => a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1);
  const lucky = new Set(cut.slice(0, over).map(({ i }) => i));
  return shares.map((s, i) => lucky.has(i) ? s + 1 : s);
}
/** Every list of 1 to 4 weights from 0 to 5 that weighs something. */
const LISTS = [1, 2, 3, 4].flatMap((n) => Array.from({ length: 6 ** n }, (_, code) => Array.from({ length: n }, (__, k) => Math.floor(code / 6 ** k) % 6)))
  .filter((w) => w.some((x) => x > 0));

/** The digest of what money.wasm answers to so many questions. Where the proved program runs, it has to give the same answers. */
export function askedAsProved(many: number, start: number): string {
  const asked = questions(many, start), ours = digest(framed(asked.map(askMoneyCore)));
  if (PROGRAM !== null) assert.equal(digest(proved(PROGRAM, asked)), ours);
  return ours;
}

test('the split that every machine runs answers as the proved program', () => {
  assert.equal(askedAsProved(3000, 1), PROVED);
  askedAsProved(20_000, 20261225);
  assert.ok(statSync(join(CORE, 'money.wasm')).size < 20_000);
});

test('every small split, and 10 000 of any size, is the split by the book', () => {
  let small = 0, unlikeSplitCents = 0;
  for (const weights of LISTS) {
    for (let total = 0; total <= 24; total++) {
      const said = splitHamilton(cents(total), weights);
      assert.deepEqual(said, byTheBook(total, weights), `${total} over ${weights.join('/')}`);
      small++;
      if (splitCents(cents(total), weights).some((s, i) => s !== said[i])) unlikeSplitCents++;
    }
  }
  assert.equal(small, 38_750);
  assert.equal(unlikeSplitCents, 17_786, 'splitCents gives what is left to the largest weights, which is another rule');
  const next = dice(7);
  for (let k = 0; k < 10_000; k++) {
    const { total, weights: some } = anySplit(next), weights = some.some((w) => w > 0) ? some : [...some, 1];
    assert.deepEqual(splitHamilton(cents(total), weights), byTheBook(total, weights), `${total} over ${weights.join('/')}`);
  }
});

test('the largest remainder gets the cent, a tie goes to the earlier one, and money back is the same split', () => {
  assert.deepEqual(splitHamilton(cents(1002), [70, 30]), [701, 301]);
  assert.deepEqual(splitCents(cents(1002), [70, 30]), [702, 300]);
  assert.deepEqual(splitHamilton(cents(100), [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(splitHamilton(cents(-1002), [70, 0, 30]), [-701, 0, -301]);
  assert.deepEqual(splitHamilton(cents(MAX_CENTS), [Number.MAX_SAFE_INTEGER - 1, 1]), [MAX_CENTS, 0]);
});

test('what has no split is refused, never guessed', () => {
  const refused = (weights: number[], total = cents(100)): void => assert.throws(() => splitHamilton(total, weights), InvariantError);
  refused([]);
  refused([0, 0]);
  refused([70, -30]);
  refused([0.5, 0.5]);
  refused([Number.NaN]);
  refused([Number.MAX_SAFE_INTEGER, 1]);
  refused(Array.from({ length: 10_001 }, () => 1));
  assert.equal(splitHamilton(cents(10_000), Array.from({ length: 10_000 }, () => 1)).length, 10_000);
  refused([1], (MAX_CENTS + 1) as Cents);
});

test('each currency has its own number of digits', () => {
  assert.deepEqual((['JPY', 'USD', 'EUR', 'GBP', 'KWD'] as const).map(minorUnitExponent), [0, 2, 2, 2, 3]);
  assert.deepEqual(ISO.map((iso) => askMoneyCore(Uint8Array.of(0, iso % 256, Math.floor(iso / 256)))[0]), [0, 2, 2, 2, 3, 255, 255, 255, 255]);
});
