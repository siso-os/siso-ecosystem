// Which files run: every file whose cached verdict is missing or stale, or all of them with --mode=cold. With
// --changed, a miss runs only when a git change since --base reaches it (the file, its import closure, its last traced
// inputs, the whole tree for a file keyed on it, or a manifest); a still-valid cached verdict is served whatever git says.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Lookup } from './cache.ts';
import { affected, changedPaths } from './changed.ts';
import type { Changed } from './changed.ts';
import { diskReader, testsNamingRows } from './fact-index.ts';
import type { NativeFactOptions } from './fact-index.ts';
import { shadow } from './selection-audit.ts';
import type { Closure } from './graph.ts';
import { gitBaseShas, gitChanges, selectSymbolTests } from './symbol-select.ts';
import type { SymbolMap } from './symbol-select.ts';

export interface Candidate { readonly file: string; readonly closure: Closure; readonly found: Lookup }
export interface SelectOptions {
  readonly root: string;
  readonly mode: 'cached' | 'cold';
  readonly changed: boolean;
  readonly base: string;
  /** Also select tests whose source or import closure references a changed path via string literals. */
  readonly factIndex?: boolean | NativeFactOptions;
  readonly auditTurn?: number;
  /** Refine changed-mode selection using a V8 block-coverage symbol map (fail-closed on unknown/manifest/parse drift). */
  readonly symbolMap?: SymbolMap | null;
}
export interface Selected<T> { readonly fresh?: ReadonlyMap<string, string>; readonly toRun: readonly T[]; readonly unaffected: ReadonlySet<string> }
export type Selection<T> = Selected<T> | { readonly error: string };

const readOptional = (root: string, rel: string): string | null => {
  try { return readFileSync(join(root, rel), 'utf8'); } catch { return null; }
};

export function select<T extends Candidate>(rows: readonly T[], o: SelectOptions): Selection<T> {
  const ch = o.changed ? changedPaths(o.root, o.base) : null;
  if (ch !== null && 'error' in ch) return { error: ch.error };
  const base = selectFor(rows, ch, o.mode);
  const fresh = new Map<string, string>();
  if (o.auditTurn && o.auditTurn % 8 === 0) {
    for (const row of rows) fresh.set(row.file, 'uncached canary');
    return { toRun: rows, unaffected: new Set(), fresh };
  }
  if (ch === null) return base;
  const useFact = o.factIndex !== undefined && o.factIndex !== false;
  const symMap = o.symbolMap ?? null;
  if (!useFact && symMap === null) return base;

  const stale = (r: T): boolean => o.mode === 'cold' || !r.found.hit;
  const unaffected = new Set(base.unaffected);
  const named = useFact && ch.paths.length > 0
    ? testsNamingRows(rows, diskReader(o.root), { changed: ch.paths }, o.factIndex === true ? {} : o.factIndex)
    : new Set<string>();
  for (const file of named) {
    unaffected.delete(file);
    fresh.set(file, 'changed path named in source');
  }
  // A changed salt (including environment) is evidence outside the git diff.
  for (const r of rows) {
    if (!r.found.hit && r.found.entry && r.found.reason === 'node, runner, flags, manifests or env changed') {
      unaffected.delete(r.file);
      fresh.set(r.file, r.found.reason);
    }
  }

  if (symMap !== null && o.mode === 'cached') {
    const changes = gitChanges(o.root, o.base);
    const shas = gitBaseShas(o.root, o.base);
    const sym = selectSymbolTests({
      map: symMap,
      changes,
      baseSha: (f) => shas.get(f) ?? null,
      currentText: (f) => readOptional(o.root, f),
    });
    if (sym.mode === 'symbol' && changes.length && ch.paths.every(p => changes.some(c => c.file === p))) {
      const picked = new Set(sym.tests);
      for (const r of rows) {
        if (!stale(r) || unaffected.has(r.file) || named.has(r.file)) continue;
        if (fresh.has(r.file) || r.closure.unresolved.length || r.closure.io || r.closure.envOpaque) continue;
        if (o.auditTurn && (!r.found.entry || r.found.entry.mode !== 'graph' || r.closure.env.length)) continue;
        if (!Object.hasOwn(symMap.tests, r.file) || picked.has(r.file)) continue;
        if (ch.paths.some(path => r.closure.files.includes(path) && !symMap.cover[path]?.[r.file])) continue;
        if (o.auditTurn && shadow(r.file, o.auditTurn)) fresh.set(r.file, 'symbol shadow');
        else unaffected.add(r.file);
      }
    }
  }
  return { toRun: rows.filter((r) => fresh.has(r.file) || (stale(r) && !unaffected.has(r.file))), unaffected, fresh };
}
/** The same, told what changed; null: whatever changed. */
export function selectFor<T extends Candidate>(rows: readonly T[], ch: Changed | null, mode: SelectOptions['mode']): Selected<T> {
  const stale = (r: T): boolean => mode === 'cold' || !r.found.hit;
  if (ch === null) return { toRun: rows.filter(stale), unaffected: new Set() };
  const changed = new Set(ch.paths);
  const reached = (r: T): boolean => {
    const entry = r.found.entry;
    if (r.closure.unresolved.length) return true;
    const traced = entry?.inputs.map((i) => i.path) ?? [];
    const tree = entry ? entry.inputs.some((i) => i.kind === 'T') : r.closure.io !== null;
    return affected({ file: r.file, closure: r.closure.files, declared: r.closure.declared, traced, tree }, changed, ch.manifests);
  };
  const unaffected = new Set(rows.filter((r) => stale(r) && !reached(r)).map((r) => r.file));
  return { toRun: rows.filter((r) => stale(r) && !unaffected.has(r.file)), unaffected };
}
