import assert from 'node:assert/strict';
import { test } from 'node:test';
import { must, parseCents } from '../contract/index.ts';
import { splitCents } from '../contract/money.ts';
import { edges, everyPair, whole } from './index.ts';
import type { Rule } from './index.ts';

const BPS = whole(0, 10_000);
/** A share of an amount in basis points, rounded half up: the rule most money code is built on. */
const share: Rule = (cents, bps) => Number((BigInt(cents) * BigInt(bps) * 2n + 10_000n) / 20_000n);
/** The same rule another way: whole part, then the remainder decides. */
const referee: Rule = (cents, bps) => {
  const n = BigInt(cents) * BigInt(bps);
  return Number(n / 10_000n) + (n % 10_000n >= 5_000n ? 1 : 0);
};

test('two versions of one rule agree on every pair, and on the edges of big amounts', () => {
  const r = everyPair([...whole(0, 300), ...edges(Number.MAX_SAFE_INTEGER)], BPS, share, referee);
  assert.deepEqual({ broken: r.broken, first: r.first }, { broken: 0, first: null });
  assert.ok(r.cases > 3_000_000, `${r.cases} pairs`);
});

test('a bug that needs one rate, one amount or one float is caught, and the first pair is named', () => {
  const float: Rule = (c, b) => Math.round(c * (b / 100) / 100);
  const oneRate: Rule = (c, b) => share(c, b === 3_333 ? 3_334 : b);
  const oneAmount: Rule = (c, b) => (c === 299 && b > 0 ? share(c, b) - 1 : share(c, b));
  const small = whole(0, 300);
  assert.deepEqual(everyPair(small, BPS, float, referee).first, { a: 250, b: 6_460, got: 161, want: 162 });
  assert.equal(everyPair(small, BPS, oneRate, referee).broken, 0, 'a hundredth of a percent moves no cent below $25');
  assert.deepEqual(everyPair(whole(2_490, 2_510), BPS, oneRate, referee).first, { a: 2_500, b: 3_333, got: 834, want: 833 });
  assert.equal(everyPair(small, BPS, oneAmount, referee).first?.a, 299);
  const overflow: Rule = (c, b) => Math.floor(((c * b + 5_000) | 0) / 10_000);
  assert.equal(everyPair(small, BPS, overflow, referee).broken, 0, 'small amounts cannot show it');
  assert.ok(everyPair(edges(1e9), BPS, overflow, referee).broken > 0, 'the edges do');
});

test('a rule that refuses where its referee answers is broken; both refusing agree; no pairs is refused', () => {
  const refuses: Rule = () => { throw new RangeError('no'); };
  assert.deepEqual(everyPair([1], [2], refuses, share), { cases: 1, broken: 1, first: { a: 1, b: 2, got: 'refused', want: 0 } });
  assert.equal(everyPair([1], [2], refuses, refuses).broken, 0);
  assert.throws(() => everyPair([], BPS, share, share), /vacuous/i);
});

test('splitCents: the first of two shares is within a cent of exact, and both add up, at every rate', () => {
  const split: Rule = (c, b) => {
    const [a = Number.NaN, rest = Number.NaN] = splitCents(must(parseCents(c)), [b, 10_000 - b]);
    return a + rest === c && Math.abs(a * 10_000 - c * b) < 10_000 ? 1 : 0;
  };
  assert.equal(everyPair([...whole(0, 40), 9_999, 123_457], BPS, split, () => 1).first, null);
});
