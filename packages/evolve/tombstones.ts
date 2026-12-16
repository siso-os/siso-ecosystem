// Tombstones: every reverted hypothesis is recorded so no future agent spends tokens on the same dead end.
// EVOLVE-TOMBSTONES.jsonl holds one siso.evolve-tombstone/1 object per line.
import { createHash } from 'node:crypto';

import { parseJson } from '../contract/contract.api.ts';
export const TOMBSTONE_SCHEMA = 'siso.evolve-tombstone/1';

export interface Tombstone {
  readonly schema: 'siso.evolve-tombstone/1';
  readonly goalId: string;
  readonly hypothesisId: string;
  readonly signature: string;
  readonly summary: string;
  readonly reason: string;
  readonly median: number;
  readonly currentBest: number;
  readonly timestamp: string;
}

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

const isRecord = (v: unknown): v is { readonly [k: string]: unknown } => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseTombstone(v: unknown, line: number): Tombstone {
  if (!isRecord(v) || v['schema'] !== TOMBSTONE_SCHEMA) throw new Error(`tombstones line ${line}: not a ${TOMBSTONE_SCHEMA} object`);
  const s = (k: string): string => {
    const x = v[k];
    if (typeof x !== 'string') throw new Error(`tombstones line ${line}: "${k}" must be a string`);
    return x;
  };
  const n = (k: string): number => {
    const x = v[k];
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`tombstones line ${line}: "${k}" must be a number`);
    return x;
  };
  return {
    schema: TOMBSTONE_SCHEMA, goalId: s('goalId'), hypothesisId: s('hypothesisId'), signature: s('signature'), summary: s('summary'),
    reason: s('reason'), median: n('median'), currentBest: n('currentBest'), timestamp: s('timestamp'),
  };
}

/** Parses JSONL text; blank lines are ignored, anything malformed throws with its line number. */
export function parseTombstones(text: string): Tombstone[] {
  const out: Tombstone[] = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue;
    let v: unknown;
    try { v = parseJson(line); } catch { throw new Error(`tombstones line ${i + 1}: invalid JSON`); }
    out.push(parseTombstone(v, i + 1));
  }
  return out;
}

/** Newest first, optionally for one goal, at most `limit`. */
export function recentTombstones(stones: readonly Tombstone[], goalId?: string, limit = 10): Tombstone[] {
  return stones.filter((t) => goalId === undefined || t.goalId === goalId)
    .toSorted((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
}
