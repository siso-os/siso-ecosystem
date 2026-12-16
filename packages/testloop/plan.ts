// Scheduling: longest-processing-time-first packing of pure files into shards, and a bounded pool that runs the
// longest invocation first so the long poles start at t=0 instead of hiding at the end of the run.
import { mapBounded } from '../contract/contract.api.ts';
import type { Isolation } from './classify.ts';
import type { Invocation } from './exec.ts';

export const UNKNOWN_MS = 1000;

/** LPT: each item, heaviest first, goes to the lightest bin. Bins that stay empty are dropped. */
export function lpt<T>(items: readonly T[], weight: (t: T) => number, bins: number): T[][] {
  const out = Array.from({ length: Math.max(1, bins) }, () => ({ load: 0, items: [] as T[] }));
  for (const item of items.toSorted((a, b) => weight(b) - weight(a))) {
    const bin = out.reduce((min, b) => (b.load < min.load ? b : min));
    bin.items.push(item);
    bin.load += weight(item);
  }
  return out.filter((b) => b.items.length > 0).map((b) => b.items);
}

/** Pure files share `slots` processes; every isolated file gets its own. Longest expected invocation first. */
export function plan(files: readonly { file: string; isolation: Isolation }[], expectedMs: (file: string) => number, slots: number): Invocation[] {
  const pure = files.filter((f) => f.isolation === 'none').map((f) => f.file);
  const alone = files.filter((f) => f.isolation === 'process').map((f) => f.file);
  const shards = lpt(pure, expectedMs, Math.min(slots, pure.length));
  const all: Invocation[] = [...shards.map((s) => ({ files: s, isolation: 'none' as const })), ...alone.map((f) => ({ files: [f], isolation: 'process' as const }))];
  const cost = (inv: Invocation): number => inv.files.reduce((n, f) => n + expectedMs(f), 0);
  return all.toSorted((a, b) => cost(b) - cost(a));
}

/** Runs fn over items with at most `limit` in flight; results keep input order (contract mapBounded). */
export const pool = <T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => mapBounded(items, limit, (item) => fn(item));
