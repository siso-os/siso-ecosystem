// `siso ci shard --shard i/N`: the files, or checks, that one of N machines runs. Every item lands on exactly one of them.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { selectShardItems } from './bijective-shard.ts';

export interface Shard { readonly index: number; readonly count: number }

/** `2/4` is the second of four machines. */
export function parseShard(text: string): Shard {
  const [, i = '', n = ''] = /^(\d{1,4})\/(\d{1,4})$/.exec(text) ?? [];
  const index = Number(i), count = Number(n);
  if (index < 1 || index > count) throw new Error('--shard needs i/N, with i from 1 to N');
  return { index, count };
}

/** The share of one machine. The order of `items` does not matter, a repeated item is refused. */
export function shardOfItems(items: readonly string[], { index, count }: Shard, seed = 0): string[] {
  const sorted = items.toSorted();
  if (new Set(sorted).size !== sorted.length) throw new Error('an item is listed twice');
  return selectShardItems(sorted, index - 1, count, { seed }).toSorted();
}

export function shardMain(args: readonly string[], out: (s: string) => void, read: () => string = () => readFileSync(0, 'utf8')): number {
  const usage = 'usage: siso ci shard --shard i/N --files "a,b,c"|- [--seed N] [--json]\n';
  const { values: v } = parseArgs({ args: [...args], options: {
    shard: { type: 'string' }, files: { type: 'string' }, seed: { type: 'string', default: '0' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (v.help) { out(usage); return 0; }
  if (v.shard === undefined || v.files === undefined || !/^\d{1,9}$/.test(v.seed)) throw new Error(usage.trim());
  const shard = parseShard(v.shard);
  const files = (v.files === '-' ? read().split(/\r?\n/) : v.files.split(',')).map(file => file.trim()).filter(Boolean);
  if (!files.length) throw new Error('--files is empty: nothing to share out');
  const mine = shardOfItems(files, shard, Number(v.seed));
  out(v.json ? JSON.stringify({ schema: 'siso.ci-shard/1', ...shard, total: files.length, files: mine }) + '\n' : mine.map(file => file + '\n').join(''));
  return 0;
}
