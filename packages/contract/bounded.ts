/**
 * How many workers a limit means: a whole number from 1 to 256, never above what was asked. A limit that is no number is 1.
 * NaN once meant no worker at all, so nothing ran and the map resolved to an empty, green list.
 *
 * @ensures Number.isInteger(result) && result >= 1 && result <= 256
 * @ensures !(limit >= 1) || result <= limit
 */
function workersFor(limit: number): number {
  return Math.max(1, Math.min(Math.floor(limit) || 1, 256));
}

// mapBounded: Promise.all with a ceiling. At most `limit` calls of fn run at once; results keep the input order; the
// first rejection rejects the whole map (the other workers stop taking new items). This is the one sanctioned way to
// fan out over a computed list (gates v2 async/unbounded-promise, ast-grep ban-unbounded-promise-all).
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const width = workersFor(limit);
  const out: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    const i = next;
    next += 1;
    if (failed || i >= items.length) return;
    try {
      out[i] = await fn(items[i] as T, i);
    } catch (error) {
      failed = true;
      throw error;
    }
    return worker();
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, () => worker()));
  return out;
}

/** One of `count` CI shards, `index` 1-based: the `i/n` a matrix job passes as --shard. */
export interface Shard { readonly index: number; readonly count: number }
/** `i/n` with 1 <= i <= n <= 64 as a Shard, else null (`0/2`, `3/2`, `1/0` and anything not `i/n`). */
export function parseShard(s: string): Shard | null {
  const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(s);
  if (m === null) return null;
  const index = Number(m[1]), count = Number(m[2]);
  return index <= count && count <= 64 ? { index, count } : null;
}
/** The items shard `index` of `count` owns: heaviest first, each to the lightest shard (ties: the earlier item, the lower
 *  shard), so the n shards split the list with no item in two, none left out, and loads close. Unweighted: every nth. */
export function inShard<T>(items: readonly T[], shard: Shard, weight: (t: T) => number = () => 1): T[] {
  const w = items.map((t) => Math.max(0, weight(t)) || 0), load = Array.from({ length: shard.count }, () => 0), mine = new Set<number>();
  for (const k of w.map((_, i) => i).toSorted((a, b) => (w[b] ?? 0) - (w[a] ?? 0) || a - b)) {
    const to = load.indexOf(Math.min(...load));
    load[to] = (load[to] ?? 0) + (w[k] ?? 0);
    if (to === shard.index - 1) mine.add(k);
  }
  return items.filter((_, k) => mine.has(k));
}
