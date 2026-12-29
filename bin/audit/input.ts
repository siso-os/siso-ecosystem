// Shared input boundary for the offline audit commands.
import { readFileSync } from 'node:fs';
import { isRecord, parseStrictJson, unknownKeys } from '../../packages/contract/contract.api.ts';

export const read = (file: string) => readFileSync(file, 'utf8');
export function json(file: string) {
  const parsed = parseStrictJson(read(file));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}
export function record(value: unknown, keys?: readonly string[]) {
  if (!isRecord(value)) throw new Error('expected an object');
  if (keys && unknownKeys(value, keys).length) throw new Error('expected fields: ' + keys.join(', '));
  return value;
}
export function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array');
  return value;
}
export function rows(value: unknown) {
  const items = list(value);
  if (!items.length) throw new Error('expected at least one row');
  return items;
}
export function name(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('expected nonempty strings');
  return value;
}
export function names(value: unknown): string[] {
  return list(value).map(name);
}
export function count(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`expected an integer in [${min}, ${max}]`);
  }
  return value;
}
export function findings(issues: readonly unknown[]) {
  return { ok: issues.length === 0, findings: issues };
}
