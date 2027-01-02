import { isRecord, parseJson } from '../../contract/contract.api.ts';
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
