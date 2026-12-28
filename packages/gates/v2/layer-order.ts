// layer-order: import graph checks (layers/inversion, imports/cycle, dead/unused-export, source/tracked-ignored).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { isRecord, parseJson, strings } from '../../contract/contract.api.ts';
import { globAnyTest } from './source.ts';
import type { Finding } from './types.ts';

export interface Layers { readonly order: readonly string[]; readonly packages: Readonly<Record<string, string>>; readonly testsMayImportAnyLayer: boolean }
export interface ImportEdge {
  readonly from: string; readonly to: string; readonly line: number; readonly names: readonly string[]; readonly star: boolean; readonly typeOnly: boolean;
}
export interface Graph { readonly edges: readonly ImportEdge[]; readonly exports: ReadonlyMap<string, ReadonlyMap<string, number>> }
export interface RawImport {
  readonly spec: string; readonly line: number; readonly names: readonly string[]; readonly star: boolean; readonly typeOnly: boolean;
}
export interface FileGraphFacts { readonly imports: readonly RawImport[]; readonly exports: readonly (readonly [string, number])[] }

const SEE = 'packages/gates/v2/layer-order.ts', CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const isTestFile = (f: string): boolean => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
export function readLayers(repo: string): Layers | null {
  const path = join(repo, 'layers.json');
  if (!existsSync(path)) return null;
  const v = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(v)) return null;
  const pk = isRecord(v['packages']) ? v['packages'] : {}, packages: Record<string, string> = {};
  for (const [k, l] of Object.entries(pk)) if (typeof l === 'string') packages[k.replace(/\/$/, '')] = l;
  return { order: strings(v['order']), packages, testsMayImportAnyLayer: v['testsMayImportAnyLayer'] !== false };
}
const lineAt = (text: string, offset: number): number => { let n = 1; for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) n++; return n; };
function workspaceNames(repo: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    if (!f.endsWith('package.json') || f === 'package.json') continue;
    const v = parseJson(readFileSync(join(repo, f), 'utf8'));
    if (isRecord(v) && typeof v['name'] === 'string') out.set(v['name'], posix.dirname(f));
  }
  return out;
}
interface WorkspaceEntry { readonly name: string; readonly prefix: string; readonly dir: string }
interface WorkspaceIndex { readonly size: number; readonly byFirst: ReadonlyMap<string, readonly WorkspaceEntry[]>; readonly empty: string | null }
function indexWorkspaces(names: ReadonlyMap<string, string>): WorkspaceIndex {
  const byFirst = new Map<string, WorkspaceEntry[]>();
  let empty: string | null = null;
  for (const [name, dir] of names) {
    if (name === '') { empty = dir; continue; }
    const slash = name.indexOf('/'), seg = slash < 0 ? name : name.slice(0, slash);
    let list = byFirst.get(seg);
    if (!list) { list = []; byFirst.set(seg, list); }
    list.push({ name, prefix: `${name}/`, dir });
  }
  return { size: names.size, byFirst, empty };
}
function workspaceBase(spec: string, ws: WorkspaceIndex): string | null {
  if (ws.size === 0) return null;
  if (spec === '') return ws.empty;
  if (spec.startsWith('/')) return ws.empty === null ? null : posix.join(ws.empty, spec.slice(1));
  const slash = spec.indexOf('/'), seg = slash < 0 ? spec : spec.slice(0, slash);
  const candidates = ws.byFirst.get(seg);
  if (!candidates) return null;
  let base: string | null = null;
  for (const entry of candidates) {
    if (spec === entry.name) base = entry.dir;
    else if (spec.startsWith(entry.prefix)) base = posix.join(entry.dir, spec.slice(entry.prefix.length));
  }
  return base;
}
function stripJsExt(base: string): string {
  if (base.endsWith('.js')) return base.slice(0, -3);
  if (base.endsWith('.mjs') || base.endsWith('.cjs') || base.endsWith('.jsx')) return base.slice(0, -4);
  return base;
}
function resolveBase(base: string, fileSet: ReadonlySet<string>): string | null {
  if (fileSet.has(base)) return base;
  const stem = stripJsExt(base);
  let cand = `${stem}.ts`; if (fileSet.has(cand)) return cand;
  cand = `${stem}.tsx`; if (fileSet.has(cand)) return cand;
  cand = `${stem}.mts`; if (fileSet.has(cand)) return cand;
  cand = `${stem}.js`; if (fileSet.has(cand)) return cand;
  cand = `${stem}.jsx`; if (fileSet.has(cand)) return cand;
  cand = `${base}/index.ts`; if (fileSet.has(cand)) return cand;
  cand = `${base}/index.tsx`; if (fileSet.has(cand)) return cand;
  cand = `${base}/index.js`; if (fileSet.has(cand)) return cand;
  return null;
}
// node:module's register() hands Node a hook file by URL, and Node itself calls that file's initialize, resolve and load.
const HOOKS: readonly string[] = ['initialize', 'resolve', 'load'];
const MODULE = /\bimport\s+([\w$*{},\s]+?)\s*from\s*(['"])(?:node:)?module\2/g, esc = (id: string): string => id.replaceAll('$', '\\$');
/** Each register() call from node:module, read as an import of the hook file its first argument spells in literals:
 *  `'./hooks.ts'`, `new URL('./hooks.ts', import.meta.url)`, `pathToFileURL(join(import.meta.dirname, 'hooks.ts')).href`. */
export function hookImports(text: string, code: string): RawImport[] {
  const calls: RegExp[] = [];
  for (const m of text.matchAll(MODULE)) {
    if (code[m.index] !== text[m.index]) continue; // the import is commented out
    const clause = m[1] ?? '', ns = /\*\s*as\s+([\w$]+)/.exec(clause)?.[1] ?? /^([\w$]+)\s*(?:,|$)/.exec(clause.trim())?.[1];
    if (ns !== undefined) calls.push(new RegExp(`(?<![\\w$.])${esc(ns)}\\s*\\.\\s*register\\s*\\(`, 'g'));
    for (const x of (/\{([^}]*)\}/.exec(clause)?.[1] ?? '').split(',')) {
      const [name, as] = x.trim().split(/\s+as\s+/);
      if (name === 'register') calls.push(new RegExp(`(?<![\\w$.])${esc(as ?? name)}\\s*\\(`, 'g'));
    }
  }
  const out: RawImport[] = [];
  for (const call of calls) for (const m of code.matchAll(call)) {
    const start = m.index + m[0].length;
    let depth = 0, end = start;
    for (; end < code.length; end++) { // the first argument ends at a comma or a close bracket at depth 0
      const c = code[end] ?? '';
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) { if (depth === 0) break; depth--; } else if (c === ',' && depth === 0) break;
    }
    const arg = text.slice(start, end), parts = [...arg.matchAll(/(['"`])([^'"`\n]*)\1/g)].map((x) => x[2] ?? ''), last = parts.at(-1) ?? '';
    if (!CODE.test(last) || parts.some((x) => x.includes(':') || x.includes('${'))) continue;
    const local = parts.length > 1 || /^\.\.?\//.test(last) || arg.includes('import.meta'), path = posix.join(...parts);
    out.push({ spec: !local ? last : path.startsWith('.') ? path : `./${path}`, line: lineAt(text, m.index), names: HOOKS, star: false, typeOnly: false });
  }
  return out;
}
export function buildGraphFromFacts(repo: string, files: readonly string[], factsOf: (f: string) => FileGraphFacts): Graph {
  const codeFiles = files.filter((f) => CODE.test(f)), fileSet = new Set(codeFiles), ws = indexWorkspaces(workspaceNames(repo, files));
  const pkgCache = new Map<string, string | null>();
  const edges: ImportEdge[] = [], exports = new Map<string, Map<string, number>>();
  for (const f of codeFiles) {
    const facts = factsOf(f), fromDir = facts.imports.length > 0 ? posix.dirname(f) : '';
    for (const imp of facts.imports) {
      let to: string | null;
      if (imp.spec.startsWith('.')) to = resolveBase(posix.normalize(posix.join(fromDir, imp.spec)), fileSet);
      else if (pkgCache.has(imp.spec)) to = pkgCache.get(imp.spec) ?? null;
      else {
        const base = workspaceBase(imp.spec, ws);
        to = base === null ? null : resolveBase(base, fileSet);
        pkgCache.set(imp.spec, to);
      }
      if (to !== null) edges.push({ from: f, to, line: imp.line, names: imp.names, star: imp.star, typeOnly: imp.typeOnly });
    }
    exports.set(f, new Map(facts.exports));
  }
  return { edges, exports };
}
export function layerOf(file: string, layers: Layers): string | null {
  let best: string | null = null, len = -1;
  for (const dir in layers.packages) {
    if (!Object.hasOwn(layers.packages, dir)) continue;
    const layer = layers.packages[dir];
    if (layer !== undefined && (file === dir || file.startsWith(`${dir}/`)) && dir.length > len) { best = layer; len = dir.length; }
  }
  return best;
}
export function layerFindings(g: Graph, layers: Layers): Finding[] {
  const out: Finding[] = [];
  const sortedPackages = Object.entries(layers.packages).toSorted((a, b) => b[0].length - a[0].length);
  const rankOf = new Map<string, number>();
  for (let i = 0; i < layers.order.length; i++) {
    const name = layers.order[i];
    if (name !== undefined && !rankOf.has(name)) rankOf.set(name, i);
  }
  const layerCache = new Map<string, string | null>(), testCache = new Map<string, boolean>();
  const cachedLayer = (file: string): string | null => {
    if (layerCache.has(file)) return layerCache.get(file) ?? null;
    let found: string | null = null;
    for (const [dir, layer] of sortedPackages) {
      if (file === dir || file.startsWith(`${dir}/`)) { found = layer; break; }
    }
    layerCache.set(file, found);
    return found;
  };
  const cachedIsTest = (file: string): boolean => {
    let hit = testCache.get(file);
    if (hit === undefined) { hit = isTestFile(file); testCache.set(file, hit); }
    return hit;
  };
  const orderText = layers.order.join(' < ');
  for (const e of g.edges) {
    if (layers.testsMayImportAnyLayer && cachedIsTest(e.from)) continue;
    const a = cachedLayer(e.from), b = cachedLayer(e.to);
    if (a === null || b === null) continue;
    const ra = rankOf.get(a) ?? -1, rb = rankOf.get(b) ?? -1;
    if (ra >= 0 && rb > ra) out.push({ gate: 'v2/layers', rule: 'layers/inversion', file: e.from, line: e.line, severity: 'error', kind: 'safety', see: SEE,
      message: `${e.from} (${a}) imports ${e.to} (${b}); layers.json orders ${orderText}, and a lower layer may not import a higher one.`,
      fix: `move the shared piece down into ${a}, or invert the dependency (the ${b} side passes it in).` });
  }
  return out;
}
const NEXT = new WeakMap<Graph, Map<string, string[]>>(); // asked once per scar, built once per graph
/** Who runs whom: a type-only import runs nothing. */
function runs(g: Graph): Map<string, string[]> {
  let next = NEXT.get(g);
  if (!next) {
    NEXT.set(g, next = new Map());
    for (const e of g.edges) if (!e.typeOnly) { const to = next.get(e.from); if (to) to.push(e.to); else next.set(e.from, [e.to]); }
  }
  return next;
}
/** Every file whose load also loads one of `wanted`: those for which `loadedFrom(g, [file])` meets it. */
export function loading(g: Graph, wanted: ReadonlySet<string>): Set<string> {
  const back = new Map<string, string[]>();
  for (const [from, list] of runs(g)) for (const to of list) { const by = back.get(to); if (by) by.push(from); else back.set(to, [from]); }
  const reach = new Set(wanted);
  for (const file of reach) for (const from of back.get(file) ?? []) reach.add(from);
  return new Set([...reach].filter((f) => g.exports.has(f)));
}
/** Every file that runs when `roots` load. */
export function loadedFrom(g: Graph, roots: readonly string[]): Set<string> {
  const next = runs(g);
  const loaded = new Set(roots.filter((f) => g.exports.has(f)));
  for (const file of loaded) for (const to of next.get(file) ?? []) loaded.add(to);
  return loaded;
}
export function cycleFindings(g: Graph): Finding[] {
  const adj = new Map<string, Array<{ to: string; line: number }>>();
  for (const e of g.edges) {
    if (e.typeOnly) continue;
    let list = adj.get(e.from);
    if (!list) { list = []; adj.set(e.from, list); }
    list.push({ to: e.to, line: e.line });
  }
  const index = new Map<string, number>(), low = new Map<string, number>(), onStack = new Set<string>(), stack: string[] = [], sccs: string[][] = [];
  let counter = 0;
  // Nodes with no outgoing non-type edges cannot be part of any cycle or reach one.
  for (const root of [...adj.keys()].toSorted()) {
    if (index.has(root)) continue;
    const frames: Array<{ v: string; list: readonly { to: string; line: number }[]; i: number }> = [{ v: root, list: adj.get(root) ?? [], i: 0 }];
    index.set(root, counter); low.set(root, counter++); stack.push(root); onStack.add(root);
    while (frames.length) {
      const top = frames[frames.length - 1];
      if (!top) break;
      const next = top.list[top.i];
      if (next) {
        top.i++;
        if (!index.has(next.to)) {
          index.set(next.to, counter); low.set(next.to, counter++); stack.push(next.to); onStack.add(next.to);
          frames.push({ v: next.to, list: adj.get(next.to) ?? [], i: 0 });
        }
        else if (onStack.has(next.to)) low.set(top.v, Math.min(low.get(top.v) ?? 0, index.get(next.to) ?? 0));
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) low.set(parent.v, Math.min(low.get(parent.v) ?? 0, low.get(top.v) ?? 0));
      if (low.get(top.v) === index.get(top.v)) {
        const comp: string[] = [];
        for (let w = stack.pop(); w !== undefined; w = w === top.v ? undefined : stack.pop()) { onStack.delete(w); comp.push(w); }
        if (comp.length > 1 || (comp.length === 1 && top.list.some((e) => e.to === top.v))) sccs.push(comp.toSorted());
      }
    }
  }
  const out: Finding[] = [];
  for (const comp of sccs) {
    const set = new Set(comp);
    for (const f of comp) out.push({ gate: 'v2/imports', rule: 'imports/cycle', file: f, line: adj.get(f)?.find((x) => set.has(x.to))?.line ?? 1,
      severity: 'error', kind: 'safety', see: SEE, message: `import cycle: ${comp.join(' -> ')} -> ${comp[0] ?? ''}.`,
      fix: 'move the shared part into a module both import, so the graph has an order.' });
  }
  return out;
}
/** What else starts a file without importing it: the repo's visible files (for wrangler configs) and its prodEntrypoints. */
export interface EntryHints { readonly visible?: readonly string[]; readonly declared?: readonly string[] }
const WRANGLER = /(^|\/)wrangler(\.[\w-]+)?\.(toml|json|jsonc)$/, WRANGLER_MAIN = /^\s*main\s*=\s*["']([^"'\n]+)["']|"main"\s*:\s*"([^"\n]+)"/gm;
function entryTest(repo: string, hints: EntryHints): (f: string) => boolean {
  const declared = (hints.declared ?? []).map((d) => posix.normalize(d));
  const isEntryGlob = globAnyTest([
    '**/index.ts', '**/index.tsx', '**/index.js', 'bin/**', '**/bin/**', '**/*.config.ts', '**/*.config.js', '**/*.tla.ts',
    'packages/*/app.ts', '**/*.d.ts', // the foundation builder bundles the first, the compiler reads the second
    ...declared,
  ]);
  const named = new Set<string>(), pkg = existsSync(join(repo, 'package.json')) ? parseJson(readFileSync(join(repo, 'package.json'), 'utf8')) : null;
  const collect = (v: unknown): void => {
    if (typeof v === 'string') for (const m of v.matchAll(/[\w./-]+\.(?:ts|tsx|js|mjs|cjs)\b/g)) named.add(posix.normalize(m[0]));
    else if (Array.isArray(v)) for (const x of v) collect(x); else if (isRecord(v)) for (const x of Object.values(v)) collect(x);
  };
  if (isRecord(pkg)) for (const k of ['main', 'module', 'bin', 'exports', 'scripts']) collect(pkg[k]);
  for (const f of hints.visible ?? []) {
    if (!WRANGLER.test(f)) continue; // Worker main from wrangler config
    for (const m of readFileSync(join(repo, f), 'utf8').matchAll(WRANGLER_MAIN)) named.add(posix.join(posix.dirname(f), m[1] ?? m[2] ?? ''));
  }
  return (f) => !f.includes('/') || isTestFile(f) || named.has(f) || isEntryGlob(f) || dirname(f) === '.';
}
export function deadExportFindings(repo: string, g: Graph, hints: EntryHints = {}): Finding[] {
  const isEntry = entryTest(repo, hints), used = new Map<string, Set<string>>(), whole = new Set<string>(), out: Finding[] = [];
  for (const e of g.edges) {
    if (e.star) whole.add(e.to);
    if (e.names.length === 0) continue;
    let set = used.get(e.to);
    if (!set) { set = new Set<string>(); used.set(e.to, set); }
    for (const n of e.names) set.add(n);
  }
  for (const [file, ex] of g.exports) {
    if (ex.size === 0 || whole.has(file) || isEntry(file)) continue;
    const fileUsed = used.get(file);
    for (const [name, line] of ex) {
      if (!fileUsed?.has(name)) out.push({ gate: 'v2/dead', rule: 'dead/unused-export', file, line, severity: 'warn', kind: 'rewrite', see: SEE,
        message: `${name} is exported but no file imports it.`, fix: 'delete it, or import it where it is meant to be used.' });
    }
  }
  return out;
}
export function trackedIgnoredFindings(files: readonly string[]): Finding[] {
  return files.map((file) => ({ gate: 'v2/source', rule: 'source/tracked-ignored', file, line: 1, severity: 'error' as const, kind: 'safety' as const, see: SEE,
    message: `${file} is tracked but an ignore rule hides it, so tools that honour .gitignore never check it.`,
    fix: 'remove the ignore rule that matches it, or stop tracking the file (git rm --cached).' }));
}
