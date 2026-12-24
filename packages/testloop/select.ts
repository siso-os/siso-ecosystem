// Which files run: every file whose cached verdict is missing or stale, or all of them with --mode=cold. With
// --changed, a miss runs only when a git change since --base reaches it (the file, its import closure, its last traced
// inputs, the whole tree for a file keyed on it, or a manifest); a still-valid cached verdict is served whatever git says.
import type { Lookup } from './cache.ts';
import { affected, changedPaths } from './changed.ts';
import type { Changed } from './changed.ts';
import type { Closure } from './graph.ts';

export interface Candidate { readonly file: string; readonly closure: Closure; readonly found: Lookup }
export interface SelectOptions { readonly root: string; readonly mode: 'cached' | 'cold'; readonly changed: boolean; readonly base: string }
export interface Selected<T> { readonly toRun: readonly T[]; readonly unaffected: ReadonlySet<string> }
export type Selection<T> = Selected<T> | { readonly error: string };

export function select<T extends Candidate>(rows: readonly T[], o: SelectOptions): Selection<T> {
  const ch = o.changed ? changedPaths(o.root, o.base) : null;
  return ch !== null && 'error' in ch ? { error: ch.error } : selectFor(rows, ch, o.mode);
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
