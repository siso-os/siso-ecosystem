// Narrowing helpers for data read as `unknown` (JSON files, tool output): no cast ever stands in for a check.
import { createHash } from 'node:crypto';
import { isRecord } from './strict-json.ts';

/** The one JSON door: text in, `unknown` out, so `any` never leaks past a parser. */
export function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

/** The string members of an array, or [] when it is not an array. */
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** A field of a record, or undefined. */
export const field = (v: unknown, key: string): unknown => (isRecord(v) ? v[key] : undefined);

/** `YYYY-MM-DD` to epoch ms at UTC midnight, or null when it is not a real calendar day (pure: no clock read). */
export function isoDay(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return days === undefined || d < 1 || d > days ? null : Date.UTC(y, mo - 1, d);
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** A scalar read from untyped data as text (strings as-is, numbers/booleans/bigints printed), else `fallback`: never
 *  "[object Object]" from an object or array that reached a log line or a path. */
export const textOf = (v: unknown, fallback = ''): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v) : fallback;
