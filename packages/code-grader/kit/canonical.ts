// Byte-deterministic JSON: object keys sorted at every depth, arrays kept in order, 2-space indent, trailing newline.
import { isRecord } from './types.ts';

export function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).toSorted()) out[k] = sortKeys(v[k]);
  return out;
}

export function canonicalJson(v: unknown): string {
  return `${JSON.stringify(sortKeys(v), null, 2)}\n`;
}
