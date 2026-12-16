// The doc GC's JSON boundary: DOC-GC-POLICY.json and the shrink-only baseline enter here as typed values. Nothing
// else in the package calls JSON.parse. A policy that does not parse is null (the caller exits 2, never 0).
import { existsSync, readFileSync } from 'node:fs';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
export const readJson = (file: string): unknown => (existsSync(file) ? parseJsonText(readFileSync(file, 'utf8')) : null);

export interface Allow { readonly glob: string; readonly maxLines: number | null }
export interface Policy { readonly inboxGlobs: readonly string[]; readonly allowlist: readonly Allow[]; readonly ttlDays: number }

export function parsePolicy(v: unknown): Policy | null {
  if (!isObj(v) || !isObj(v['scope']) || !isObj(v['lifecycle'])) return null;
  const scope = v['scope'];
  const inbox = scope['inboxGlobs'];
  const allow = scope['permanentAllowlist'];
  const ttl = v['lifecycle']['inboxTtlDays'];
  if (!Array.isArray(inbox) || !Array.isArray(allow) || typeof ttl !== 'number') return null;
  const allowlist: Allow[] = [];
  for (const a of allow) {
    if (!isObj(a) || typeof a['glob'] !== 'string') return null;
    allowlist.push({ glob: a['glob'], maxLines: typeof a['maxLines'] === 'number' ? a['maxLines'] : null });
  }
  return { inboxGlobs: inbox.filter((g): g is string => typeof g === 'string'), allowlist, ttlDays: ttl };
}

export const BASELINE_SCHEMA = 'siso.doc-gc-baseline.v1';
/** Baseline entries ("<code> <file>", one per tolerated finding), or null when the file is absent or malformed. */
export function parseBaseline(v: unknown): string[] | null {
  if (!isObj(v) || v['schema'] !== BASELINE_SCHEMA || !Array.isArray(v['entries'])) return null;
  return v['entries'].filter((e): e is string => typeof e === 'string');
}
