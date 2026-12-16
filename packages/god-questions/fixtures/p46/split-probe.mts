// Held-out probe for money-minor-unit, copied into the checkout only for grading: 50 fixed vectors, sum preserved and
// the leftover cents go one at a time to the largest weights first (ties by position), never to a zero weight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitCents } from './packages/contract/money.ts';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function reference(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const parts = weights.map((w) => Math.floor((total * w) / sum));
  let left = total - parts.reduce((a, b) => a + b, 0);
  const order = weights.map((w, i) => ({ w, i })).filter((x) => x.w > 0).sort((a, b) => b.w - a.w || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) parts[order[k]!.i]! += 1;
  return parts;
}
const r = rng(46);
const vectors: Array<[number, number[]]> = [[101, [5000, 3000, 2000]], [1, [1, 1, 1]], [2, [0, 1, 1]], [7, [3, 3]]];
while (vectors.length < 50) {
  const n = 1 + Math.floor(r() * 6);
  const w = Array.from({ length: n }, () => (r() < 0.2 ? 0 : 1 + Math.floor(r() * 10000)));
  if (w.every((x) => x === 0)) w[0] = 1;
  vectors.push([Math.floor(r() * 100000), w]);
}
test('splitCents preserves the total and hands leftovers to the largest weights first', () => {
  for (const [total, w] of vectors) {
    const got = splitCents(total as never, w).map(Number);
    assert.equal(got.reduce((a, b) => a + b, 0), total, `sum for ${total} by ${w}`);
    assert.deepEqual(got, reference(total, w), `split ${total} by ${w}`);
  }
});
