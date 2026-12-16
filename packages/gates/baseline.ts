// Shrink-only ratchet. A baseline holds, per gate, file and rule, how many error findings the tree had when it was
// adopted. A run fails only where a count grew. Writing a baseline after adoption only ever lowers counts; a new
// finding is fixed, never added. A path ending in .json is one file for every gate; any other path is a directory with
// one file per gate, so two PRs that touch different gates never write the same baseline file.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding } from './types.ts';
import { readJsonFile } from '../contract/contract.api.ts';

export type Counts = Record<string, Record<string, Record<string, number>>>; // gate -> file -> rule -> n

export interface Comparison {
  readonly regressions: readonly Finding[];
  /** Groups whose count fell below the baseline: the baseline can shrink. */
  readonly improved: number;
  readonly baselined: number;
}

const single = (path: string): boolean => path.endsWith('.json');

function countFindings(findings: readonly Finding[]): Counts {
  const out: Counts = {};
  for (const f of findings) {
    if (f.severity !== 'error') continue;
    const g = (out[f.gate] ??= {});
    const file = (g[f.file] ??= {});
    file[f.rule] = (file[f.rule] ?? 0) + 1;
  }
  return out;
}

export function loadBaseline(path: string): Counts | null {
  if (!existsSync(path)) return null;
  if (single(path)) {
    const doc = readJsonFile(path) as { gates?: Counts };
    return doc.gates ?? {};
  }
  const out: Counts = {};
  for (const name of readdirSync(path)) {
    if (!name.endsWith('.baseline.json')) continue;
    const doc = readJsonFile(join(path, name)) as { gate: string; counts: Counts[string] };
    out[doc.gate] = doc.counts;
  }
  return out;
}

export function compare(findings: readonly Finding[], baseline: Counts | null, gates: readonly string[]): Comparison {
  const current = countFindings(findings);
  const regressed = new Set<string>();
  let improved = 0;
  let baselined = 0;
  for (const gate of gates) {
    const cur = current[gate] ?? {};
    const was = baseline?.[gate] ?? {};
    for (const [file, rules] of Object.entries(cur)) {
      for (const [rule, n] of Object.entries(rules)) {
        const allowed = was[file]?.[rule] ?? 0;
        baselined += Math.min(n, allowed);
        if (n > allowed) regressed.add(`${gate}\0${file}\0${rule}`);
      }
    }
    for (const [file, rules] of Object.entries(was)) {
      for (const [rule, n] of Object.entries(rules)) if ((cur[file]?.[rule] ?? 0) < n) improved++;
    }
  }
  const regressions = findings.filter((f) => f.severity === 'error' && regressed.has(`${f.gate}\0${f.file}\0${f.rule}`));
  return { regressions, improved, baselined };
}

export interface WriteResult {
  readonly written: boolean;
  readonly refused: readonly string[];
}

/**
 * mode `init` writes today's counts (first adoption). mode `shrink` keeps min(old, now) for keys the baseline has,
 * drops zeros, and refuses (writes nothing) when any key would grow or appear.
 */
export function writeBaseline(path: string, findings: readonly Finding[], gates: readonly string[], mode: 'init' | 'shrink'): WriteResult {
  const current = countFindings(findings);
  const old = loadBaseline(path);
  const next: Counts = {};
  const refused: string[] = [];
  for (const gate of gates) {
    const cur = current[gate] ?? {};
    const was = old?.[gate];
    const g: Record<string, Record<string, number>> = {};
    if (mode === 'init' || !was) {
      if (mode === 'shrink' && Object.keys(cur).length) refused.push(`${gate}: no baseline to shrink; use --init-baseline once`);
      Object.assign(g, cur);
    } else {
      for (const [file, rules] of Object.entries(cur)) {
        for (const [rule, n] of Object.entries(rules)) if (n > (was[file]?.[rule] ?? 0)) refused.push(`${gate} ${file} ${rule}: ${was[file]?.[rule] ?? 0} -> ${n}`);
      }
      for (const [file, rules] of Object.entries(was)) {
        for (const [rule, n] of Object.entries(rules)) {
          const keep = Math.min(n, cur[file]?.[rule] ?? 0);
          if (keep > 0) (g[file] ??= {})[rule] = keep;
        }
      }
    }
    next[gate] = sortCounts(g);
  }
  if (refused.length) return { written: false, refused };
  if (single(path)) {
    const merged = { ...old, ...next };
    writeFileSync(path, `${JSON.stringify({ version: 1, gates: sortKeys(merged) }, null, 1)}\n`);
  } else {
    mkdirSync(path, { recursive: true });
    for (const gate of gates) {
      // A v2 gate is `v2/<family>`: the slash would name a folder, so the file name spells it `v2~<family>`.
      writeFileSync(join(path, `${gate.replaceAll('/', '~')}.baseline.json`), `${JSON.stringify({ version: 1, gate, counts: next[gate] ?? {} }, null, 1)}\n`);
    }
  }
  return { written: true, refused };
}

function sortKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
function sortCounts(g: Record<string, Record<string, number>>): Record<string, Record<string, number>> {
  return sortKeys(Object.fromEntries(Object.entries(g).map(([f, r]) => [f, sortKeys(r)])));
}
