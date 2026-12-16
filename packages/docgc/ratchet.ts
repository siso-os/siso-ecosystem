// The shrink-only baseline (the import-walls pattern): each entry is "<code> <file>", one per tolerated finding, so
// the same debt may appear twice. A finding beyond its entries is fresh (exit 1); an entry no finding uses is stale
// (exit 1, delete it), so a paid debt cannot hide a new one. Rewriting a baseline may drop entries, never add one.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Finding } from './checks.ts';
import { BASELINE_SCHEMA, parseBaseline, readJson } from './parse.ts';

export const keyOf = (f: Finding): string => `${f.code} ${f.file}`;

export interface Applied { readonly fresh: readonly Finding[]; readonly tolerated: readonly Finding[]; readonly stale: readonly string[] }

export function applyBaseline(findings: readonly Finding[], entries: readonly string[]): Applied {
  const budget = new Map<string, number>();
  for (const k of entries) budget.set(k, (budget.get(k) ?? 0) + 1);
  const fresh: Finding[] = [];
  const tolerated: Finding[] = [];
  for (const f of findings) {
    const left = budget.get(keyOf(f)) ?? 0;
    if (left > 0) {
      budget.set(keyOf(f), left - 1);
      tolerated.push(f);
    } else fresh.push(f);
  }
  const stale = [...budget].flatMap(([k, n]) => Array.from({ length: n }, () => k)).toSorted();
  return { fresh, tolerated, stale };
}

export type Loaded = { readonly entries: readonly string[] } | { readonly error: string };

export function loadBaseline(file: string): Loaded {
  if (!existsSync(file)) return { error: `baseline ${file} does not exist (write one with --write-baseline)` };
  const entries = parseBaseline(readJson(file));
  return entries ? { entries } : { error: `baseline ${file} is not a ${BASELINE_SCHEMA} file` };
}

/** The 1-based line an entry sits on in the baseline file, so a stale entry is reported as file:line. */
export function entryLine(file: string, entry: string): number {
  const at = readFileSync(file, 'utf8').split('\n').findIndex((l) => l.includes(JSON.stringify(entry)));
  return at < 0 ? 1 : at + 1;
}

/** Entries a rewrite would add beyond the old baseline: non-empty means the write is refused. */
export const growsBy = (findings: readonly Finding[], old: readonly string[]): string[] => applyBaseline(findings, old).fresh.map(keyOf);

export function saveBaseline(file: string, findings: readonly Finding[]): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ schema: BASELINE_SCHEMA, entries: findings.map(keyOf).toSorted() }, null, 2)}\n`);
  renameSync(tmp, file);
}
