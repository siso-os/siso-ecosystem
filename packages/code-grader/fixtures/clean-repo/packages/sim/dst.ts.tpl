// Deterministic simulation: one seeded PRNG drives every case; five invariants are checked for each seed.
import { addMinor, parseStatus, splitMinor } from '@acme/core';

export const SEEDS = 1000;

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

const invariantSplitConserves = (whole: bigint, parts: number): boolean => splitMinor(whole, parts).reduce(addMinor, 0n) === whole;
const invariantSplitFair = (whole: bigint, parts: number): boolean => {
  const xs = splitMinor(whole, parts);
  return xs.every((x) => x - (xs[0] ?? 0n) <= 1n && (xs[0] ?? 0n) - x <= 1n);
};
const invariantSplitCount = (whole: bigint, parts: number): boolean => splitMinor(whole, parts).length === parts;
const invariantOfflineWins = (words: string): boolean => parseStatus(`${words} offline`) === 'offline';
const invariantEmptyIsLive = (): boolean => parseStatus('') === 'live';

export function runSeeds(count: number): { readonly passed: number; readonly failed: number } {
  let passed = 0;
  for (let seed = 0; seed < count; seed += 1) {
    const next = prng(seed);
    const whole = BigInt(next() % 1_000_000);
    const parts = 1 + (next() % 7);
    const ok = invariantSplitConserves(whole, parts) && invariantSplitFair(whole, parts) && invariantSplitCount(whole, parts)
      && invariantOfflineWins(next() % 2 === 0 ? 'live' : 'stale') && invariantEmptyIsLive();
    if (ok) passed += 1;
  }
  return { passed, failed: count - passed };
}
