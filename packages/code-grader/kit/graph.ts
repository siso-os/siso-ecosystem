// The import graph: relative and workspace-package imports (including package.json `exports` subpaths, dynamic
// `import()`, and `new URL(..., import.meta.url)`) resolved to repo files, entrypoints, deterministic shortest-chain
// reachability, and import cycles (Tarjan SCC over value imports; `import type` cannot cycle at runtime).
import { dirname, posix } from 'node:path';
import { lineOf } from './lines.ts';
import { isRecord } from './types.ts';
import type { Graph, ImportEdge, ImportKind, SourceFile } from './types.ts';

const IMPORT = new RegExp([
  /(?:^|[\s;}])(import|export)\s+(type\s+)?([^'"`;]*?)\s*from\s*['"]([^'"]+)['"]/.source,
  /(?:^|[\s;(=[,?:!&|{+])import\s*\(\s*['"]([^'"]+)['"]\s*(?:,|\))/.source,
  /(?:^|[\s;}])import\s+['"]([^'"]+)['"]/.source,
  /\bnew\s+URL\s*\(\s*['"](\.\.?\/[^'"]+\.(?:[cm]?[jt]sx?))['"]\s*,\s*import\.meta\.url\s*\)/.source,
].join('|'), 'gm');
const EXT_TRY = [
  '', '.ts', '.tsx', '.mts', '.cts', '/index.ts', '/index.tsx', '/index.mts', '.js', '.jsx', '.mjs', '.cjs', '/index.js', '/index.jsx', '/index.mjs',
];
const MAIN_GUARD = new RegExp([
  /import\.meta\.main\b|process\.argv\[1\][\s\S]{0,160}import\.meta\.(?:url|filename)/.source,
  /import\.meta\.(?:url|filename)[\s\S]{0,160}process\.argv\[1\]/.source,
].join('|'));
const EXPORT_CONDITIONS = ['import', 'node', 'default'] as const;

function namesOf(clause: string): { readonly names: string[]; readonly star: boolean; readonly allInlineType: boolean } {
  const star = /\*/.test(clause);
  const brace = /\{([\s\S]*)\}/.exec(clause);
  const items = brace === null ? [] : (brace[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const names = items.map((s) => s.replace(/^type\s+/, '').split(/\s+as\s+/)[0] ?? '').filter((s) => /^[\w$]+$/.test(s));
  const dflt = /^\s*([\w$]+)\s*(?:,|$)/.exec(clause);
  const hasDefault = dflt !== null && dflt[1] !== undefined && dflt[1] !== 'type';
  if (hasDefault) names.push('default');
  const allInlineType = !star && !hasDefault && items.length > 0 && items.every((s) => /^type\s+[\w$]/.test(s));
  return { names, star, allInlineType };
}

interface ExportRule { readonly key: string; readonly target: string }
interface PkgMeta { readonly dir: string; readonly exports: readonly ExportRule[]; readonly main: string | null }
interface Workspace { readonly byName: ReadonlyMap<string, PkgMeta>; readonly entries: readonly string[] }

function exportTarget(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (!isRecord(v)) return null;
  for (const cond of EXPORT_CONDITIONS) {
    const t = exportTarget(v[cond]);
    if (t !== null) return t;
  }
  return null;
}

function exportRules(exp: unknown): ExportRule[] {
  if (typeof exp === 'string') return [{ key: '.', target: exp }];
  if (!isRecord(exp)) return [];
  const keys = Object.keys(exp);
  if (!keys.some((k) => k.startsWith('.'))) {
    const t = exportTarget(exp);
    return t === null ? [] : [{ key: '.', target: t }];
  }
  const out: ExportRule[] = [];
  for (const key of keys) {
    const t = exportTarget(exp[key]);
    if (t !== null) out.push({ key, target: t });
  }
  return out;
}

function pkgEntry(dir: string, pkg: Record<string, unknown>, has: (p: string) => boolean): string[] {
  const out: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v === 'string') out.push(posix.normalize(posix.join(dir, v)));
    else if (isRecord(v)) for (const x of Object.values(v)) add(x);
  };
  add(pkg['main']);
  add(pkg['types']);
  add(pkg['exports']);
  add(pkg['bin']);
  const scripts = pkg['scripts'];
  if (isRecord(scripts)) {
    for (const s of Object.values(scripts)) {
      if (typeof s !== 'string') continue;
      for (const m of s.matchAll(/(?:^|\s)["']?([\w./-]+\.[cm]?tsx?)\b/g)) if (m[1] !== undefined && !m[1].includes('*')) add(m[1]);
    }
  }
  for (const guess of ['index.ts', 'src/index.ts', 'mod.ts']) if (has(posix.join(dir, guess))) out.push(posix.join(dir, guess));
  return out.filter(has);
}

function workspace(files: readonly SourceFile[], json: (rel: string) => unknown, has: (p: string) => boolean): Workspace {
  const byName = new Map<string, PkgMeta>();
  const entries: string[] = [];
  for (const f of files) {
    if (f.base !== 'package.json' || f.kind === 'fixture') continue;
    const pkg = json(f.rel);
    if (!isRecord(pkg)) continue;
    const dir = dirname(f.rel) === '.' ? '' : dirname(f.rel);
    if (typeof pkg['name'] === 'string') {
      byName.set(pkg['name'], {
        dir,
        exports: exportRules(pkg['exports']),
        main: typeof pkg['main'] === 'string' ? pkg['main'] : null,
      });
    }
    entries.push(...pkgEntry(dir, pkg, has));
  }
  return { byName, entries };
}

function tryFile(base: string, has: (p: string) => boolean): string | null {
  const norm = posix.normalize(base);
  // TypeScript lets `./a.js` mean a.ts or a.tsx.
  const stems = /\.[cm]?jsx?$/.test(norm)
    ? [norm, norm.replace(/\.([cm]?)js(x?)$/, '.$1ts$2'), norm.replace(/\.js$/, '.tsx')]
    : [norm];
  for (const stem of stems) for (const e of EXT_TRY) if (has(stem + e)) return stem + e;
  return null;
}

function matchExport(rules: readonly ExportRule[], subpath: string): string | null {
  for (const r of rules) if (r.key === subpath) return r.target;
  for (const r of rules) {
    const star = r.key.indexOf('*');
    if (star < 0) continue;
    const pre = r.key.slice(0, star), suf = r.key.slice(star + 1);
    if (subpath.startsWith(pre) && subpath.endsWith(suf) && subpath.length >= pre.length + suf.length) {
      return r.target.replace('*', subpath.slice(pre.length, subpath.length - suf.length));
    }
  }
  return null;
}

function resolveSpec(from: string, spec: string, has: (p: string) => boolean, ws: Workspace): string | null {
  if (spec.startsWith('.')) return tryFile(posix.join(posix.dirname(from), spec), has);
  const parts = spec.split('/');
  const nameLen = spec.startsWith('@') ? 2 : 1;
  const meta = ws.byName.get(parts.slice(0, nameLen).join('/'));
  if (meta === undefined) return null;
  const sub = parts.slice(nameLen).join('/');
  const subpath = sub === '' ? '.' : `./${sub}`;
  const exp = matchExport(meta.exports, subpath);
  if (exp !== null) {
    const hit = tryFile(posix.join(meta.dir, exp), has);
    if (hit !== null) return hit;
  }
  if (sub === '') {
    if (meta.main !== null) {
      const hit = tryFile(posix.join(meta.dir, meta.main), has);
      if (hit !== null) return hit;
    }
    for (const g of ['index.ts', 'src/index.ts', 'mod.ts']) if (has(posix.join(meta.dir, g))) return posix.join(meta.dir, g);
    return null;
  }
  return tryFile(posix.join(meta.dir, sub), has);
}

/** `typeof import('./x.ts')` and `import('./x.ts').Type` (member other than then/catch/finally) are erased type positions. */
function isTypePositionDynamic(text: string, kwAt: number, matchEnd: number): boolean {
  const before = text.slice(Math.max(0, kwAt - 16), kwAt);
  if (/\btypeof\s+$/.test(before)) return true;
  if (text.charAt(matchEnd - 1) === ')') {
    const after = /^\s*\.\s*([\w$]+)/.exec(text.slice(matchEnd, matchEnd + 40));
    if (after !== null && after[1] !== 'then' && after[1] !== 'catch' && after[1] !== 'finally') return true;
  }
  return false;
}

function importsOf(f: SourceFile, has: (p: string) => boolean, ws: Workspace): ImportEdge[] {
  const out: ImportEdge[] = [];
  for (const m of f.noComments.matchAll(IMPORT)) {
    const fromSpec = m[4], dynSpec = m[5], bareSpec = m[6], urlSpec = m[7];
    const spec = fromSpec ?? dynSpec ?? bareSpec ?? urlSpec;
    if (spec === undefined || /^(?:node:|https?:)/.test(spec)) continue;
    const lead = m[0].search(/\b(?:import|export|new)\b/);
    const at = m.index + (lead < 0 ? 0 : lead);
    const probeLen = urlSpec !== undefined ? 3 : 6;
    if (f.code.slice(at, at + probeLen) !== f.noComments.slice(at, at + probeLen)) continue;
    let typeOnly = false;
    let kind: ImportKind = 'static';
    let names: readonly string[] = [];
    let star = false;
    if (fromSpec !== undefined) {
      const clauseText = m[3] ?? '';
      const trimmed = clauseText.trim();
      // `import type from 'x'` and `import type, { a } from 'x'` bind a default value named `type`.
      const kwType = m[2] !== undefined && trimmed !== '' && !trimmed.startsWith(',');
      const clause = namesOf(clauseText);
      typeOnly = kwType || clause.allInlineType;
      const isExport = m[1] === 'export';
      kind = isExport ? (typeOnly ? 'reexport-type' : 'reexport') : (typeOnly ? 'type' : 'static');
      names = isExport && clause.names.length === 0 ? [] : clause.names;
      star = clause.star;
    } else if (dynSpec !== undefined) {
      typeOnly = isTypePositionDynamic(f.noComments, at, m.index + m[0].length);
      kind = typeOnly ? 'type' : 'dynamic';
      star = !typeOnly;
    } else if (urlSpec !== undefined) {
      kind = 'url';
    }
    out.push({ from: f.rel, spec, to: resolveSpec(f.rel, spec, has, ws), line: lineOf(f, at), typeOnly, kind, names, star });
  }
  return out;
}

export interface Reach { readonly parent: ReadonlyMap<string, string | undefined> }

/** Deterministic shortest-chain BFS from `roots`, following edges for which `follow(e)` returns true. */
export function reachFrom(g: Graph, roots: readonly string[], follow: (e: ImportEdge) => boolean): Reach {
  const parent = new Map<string, string | undefined>();
  const queue: string[] = [];
  for (const r of roots) {
    if (parent.has(r)) continue;
    parent.set(r, undefined);
    queue.push(r);
  }
  for (let qi = 0; qi < queue.length; qi += 1) {
    const file = queue[qi];
    if (file === undefined) continue;
    const nexts = [...new Set((g.out.get(file) ?? []).filter((e) => e.to !== null && follow(e)).map((e) => e.to ?? ''))].toSorted();
    for (const next of nexts) {
      if (parent.has(next)) continue;
      parent.set(next, file);
      queue.push(next);
    }
  }
  return { parent };
}

/** Reconstructs the shortest import chain `root -> ... -> file`, or `[]` when `file` is not reached. */
export function chainTo(reach: Reach, file: string): string[] {
  if (!reach.parent.has(file)) return [];
  const chain: string[] = [];
  let cur: string | undefined = file;
  while (cur !== undefined && chain.length <= reach.parent.size) {
    chain.push(cur);
    cur = reach.parent.get(cur);
  }
  return chain.toReversed();
}

function tarjan(nodes: readonly string[], next: (n: string) => readonly string[]): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  let counter = 0;
  const strong = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of next(v)) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      for (let w = stack.pop(); w !== undefined; w = stack.pop()) {
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) out.push(comp.toSorted());
    }
  };
  for (const n of nodes) if (!index.has(n)) strong(n);
  return out.toSorted((a, b) => ((a[0] ?? '') < (b[0] ?? '') ? -1 : 1));
}

export function cyclesOf(nodes: readonly string[], next: (n: string) => readonly string[]): string[][] {
  return tarjan(nodes, next);
}

export function buildGraph(code: readonly SourceFile[], all: readonly SourceFile[], json: (rel: string) => unknown): Graph {
  const known = new Set(all.map((f) => f.rel));
  const has = (p: string): boolean => known.has(p);
  const ws = workspace(all, json, has);
  const edges = code.flatMap((f) => importsOf(f, has, ws));
  const out = new Map<string, ImportEdge[]>();
  const inbound = new Map<string, number>();
  for (const e of edges) {
    out.set(e.from, [...(out.get(e.from) ?? []), e]);
    if (e.to !== null && e.to !== e.from) inbound.set(e.to, (inbound.get(e.to) ?? 0) + 1);
  }
  const prod = code.filter((f) => f.kind === 'prod');
  const guarded = prod.filter((f) => /(?:^|\/)bin\//.test(f.rel) || MAIN_GUARD.test(f.noComments));
  const entries = [...new Set([...ws.entries.filter((p) => !p.endsWith('.json')), ...guarded.map((f) => f.rel)])].toSorted();
  const reached = new Set<string>();
  const queue = [...entries];
  for (let qi = 0; qi < queue.length; qi += 1) {
    const n = queue[qi] ?? '';
    if (reached.has(n)) continue;
    reached.add(n);
    for (const e of out.get(n) ?? []) if (e.to !== null && !reached.has(e.to)) queue.push(e.to);
  }
  const valueNext = (n: string): string[] =>
    (out.get(n) ?? []).filter((e) => !e.typeOnly && e.kind !== 'url' && e.to !== null).map((e) => e.to ?? '');
  const cycles = cyclesOf(prod.map((f) => f.rel), valueNext);
  return { edges, out, inbound, entries, reached, cycles };
}
