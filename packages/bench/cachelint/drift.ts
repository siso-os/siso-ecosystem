// The price table and STACK-DECISIONS.json must agree, or one of them is stale: each model's read multiplier (hit/base)
// against promptCachePricing.cacheReadMultiplier (its model id, else `default`), and every 5m and 1h write multiplier
// against cacheWriteMultiplier. A repo without the block has nothing to drift from.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseStackPricing } from './parse.ts';
import { PRICES } from './prices.ts';
import { FIX, type Finding } from './rules.ts';

const STACK = 'STACK-DECISIONS.json';
const same = (a: number, b: number): boolean => Math.abs(a - b) < 1e-12;

export function priceDrift(root: string): Finding[] {
  if (!existsSync(join(root, STACK))) return [];
  const text = readFileSync(join(root, STACK), 'utf8');
  const stack = parseStackPricing(text);
  if (!stack) return [];
  const lines = text.split('\n');
  const from = Math.max(0, lines.findIndex((l) => l.includes('"promptCachePricing"')));
  const lineOfKey = (key: string): number => {
    const i = lines.findIndex((l, n) => n >= from && l.includes(`"${key}"`));
    return i < 0 ? from + 1 : i + 1;
  };
  const out: Finding[] = [];
  const drift = (key: string, theirs: number, ours: number, what: string): void => {
    if (!same(theirs, ours)) {
      out.push({
        code: 'price-drift', file: STACK, line: lineOfKey(key),
        message: `${what}: STACK says ${theirs}, the price table says ${ours}`, fix: FIX['price-drift'],
      });
    }
  };
  for (const model of new Set(PRICES.map((p) => p.model))) {
    const p = PRICES.find((x) => x.model === model);
    const key = stack.read.has(model) ? model : 'default';
    const theirs = stack.read.get(key);
    if (p && theirs !== undefined) drift(key, theirs, p.hit / p.base, `${model} cache read multiplier`);
  }
  for (const p of PRICES) {
    for (const [key, ours] of [['5m', p.write5m / p.base], ['1h', p.write1h / p.base]] as const) {
      const theirs = stack.write.get(key);
      if (theirs !== undefined) drift(key, theirs, ours, `${p.model} (${p.tier}) ${key} cache write multiplier`);
    }
  }
  return [...new Map(out.map((f) => [`${f.line} ${f.message}`, f])).values()];
}
