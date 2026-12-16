// The knowledge base's JSON boundary: every registry file and vault line enters here and leaves as plain values.
// Nothing else in the package calls JSON.parse. A missing or malformed file reads as absent, never as a throw.
import { existsSync, readFileSync } from 'node:fs';

export type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
export const objs = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);

export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export const readJson = (file: string): unknown => (existsSync(file) ? parseJsonText(readFileSync(file, 'utf8')) : null);

/** One object per non-empty line; a malformed line is dropped. */
export const readJsonl = (file: string): Json[] =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map(parseJsonText).filter(isObj) : [];
