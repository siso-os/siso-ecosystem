// Tombstones: every reverted hypothesis is recorded so no future agent spends tokens on the same dead end.
// EVOLVE-TOMBSTONES.jsonl holds one siso.evolve-tombstone/1 object per line.
import { createHash } from 'node:crypto';

import type { Tombstone } from '../../bench/miner/index.ts';
export { parseTombstones, TOMBSTONE_SCHEMA } from '../../bench/miner/index.ts';
export type { Tombstone } from '../../bench/miner/index.ts';

const STOP = new Set(['a', 'an', 'the', 'to', 'of', 'and', 'or', 'in', 'on', 'for', 'with', 'by', 'via', 'use', 'using']);

/** Order- and phrasing-insensitive fingerprint: lowercased words, stop words dropped, de-duplicated, sorted, hashed. */
export function hypothesisSignature(summary: string): string {
  const words = [...new Set(summary.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0 && !STOP.has(w)))].toSorted();
  return createHash('sha256').update(words.join(' ')).digest('hex').slice(0, 16);
}

/** The tombstone a hypothesis repeats (same goal, and same id or same signature), if any. */
export function findTombstone(stones: readonly Tombstone[], goalId: string, hypothesisId: string, signature: string): Tombstone | null {
  return stones.find((t) => t.goalId === goalId && (t.hypothesisId === hypothesisId || t.signature === signature)) ?? null;
}

/** Newest first, optionally for one goal, at most `limit`. */
export function recentTombstones(stones: readonly Tombstone[], goalId?: string, limit = 10): Tombstone[] {
  return stones.filter((t) => goalId === undefined || t.goalId === goalId)
    .toSorted((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
}
