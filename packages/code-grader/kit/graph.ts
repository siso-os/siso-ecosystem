// The import graph: relative and workspace-package imports resolved to repo files, entrypoints, the set reached from
// them, and import cycles (Tarjan SCC over value imports; `import type` cannot cycle at runtime).
import { dirname, posix } from 'node:path';
import { lineOf } from './lines.ts';
import { isRecord } from './types.ts';
import type { Graph, ImportEdge, SourceFile } from './types.ts';

const IMPORT = new RegExp([
  /(?:^|[\s;}])(import|export)\s+(type\s+)?([^'"`;]*?)\s*from\s*['"]([^'"]+)['"]/.source,
  /(?:^|[\s;(=])import\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/.source,
].join('|'), 'gm');
const EXT_TRY = ['', '.ts', '.tsx', '.mts', '.cts', '/index.ts', '/index.tsx', '/index.mts'];
const MAIN_GUARD = new RegExp([
  /import\.meta\.main\b|process\.argv\[1\][\s\S]{0,160}import\.meta\.(?:url|filename)/.source,
  /import\.meta\.(?:url|filename)[\s\S]{0,160}process\.argv\[1\]/.source,
].join('|'));


function namesOf(clause: string): { readonly names: string[]; readonly star: boolean } {
  const star = /\*/.test(clause);
  const brace = /\{([\s\S]*)\}/.exec(clause);
  const names = brace === null ? [] : (brace[1] ?? '').split(',').map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0] ?? '').filter((s) =>
    /^[\w$]+$/.test(s));
  const dflt = /^\s*([\w$]+)\s*(?:,|$)/.exec(clause);
  if (dflt !== null && dflt[1] !== undefined && dflt[1] !== 'type') names.push('default');
  return { names, star };
}

interface Workspace { readonly byName: ReadonlyMap<string, string>; readonly entries: readonly string[] }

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
  const byName = new Map<string, string>();
  const entries: string[] = [];
  for (const f of files) {
    if (f.base !== 'package.json' || f.kind === 'fixture') continue;
    const pkg = json(f.rel);
    if (!isRecord(pkg)) continue;
    const dir = dirname(f.rel) === '.' ? '' : dirname(f.rel);
    if (typeof pkg['name'] === 'string') byName.set(pkg['name'], dir);
    entries.push(...pkgEntry(dir, pkg, has));
  }
  return { byName, entries };
}

function resolveSpec(from: string, spec: string, has: (p: string) => boolean, ws: Workspace): string | null {
  let base: string;
  if (spec.startsWith('.')) base = posix.normalize(posix.join(posix.dirname(from), spec));
  else {
    const parts = spec.split('/');
    const nameLen = spec.startsWith('@') ? 2 : 1;
    const dir = ws.byName.get(parts.slice(0, nameLen).join('/'));
    if (dir === undefined) return null;
    const sub = parts.slice(nameLen).join('/');
    if (sub === '') {
      for (const g of ['index.ts', 'src/index.ts', 'mod.ts']) if (has(posix.join(dir, g))) return posix.join(dir, g);
      return null;
    }
    base = posix.join(dir, sub);
  }
  const stems = /\.[cm]?jsx?$/.test(base) ? [base, base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')] : [base];
  for (const stem of stems) for (const e of EXT_TRY) if (has(stem + e)) return stem + e;
  return null;
}

function importsOf(f: SourceFile, has: (p: string) => boolean, ws: Workspace): ImportEdge[] {
  const out: ImportEdge[] = [];
  for (const m of f.noComments.matchAll(IMPORT)) {
    const spec = m[4] ?? m[5] ?? m[6];
    if (spec === undefined || /^(?:node:|https?:)/.test(spec)) continue;
    const at = m.index + (m[0].length - m[0].trimStart().length);
    if (f.code.slice(at, at + 6) !== f.noComments.slice(at, at + 6)) continue;
    const clause = namesOf(m[3] ?? '');
    out.push({
      from: f.rel, spec, to: resolveSpec(f.rel, spec, has, ws), line: lineOf(f, at),
      typeOnly: m[2] !== undefined, names: m[1] === 'export' && clause.names.length === 0 ? [] : clause.names,
      star: clause.star || m[5] !== undefined,
    });
  }
  return out;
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
  const valueNext = (n: string): string[] => (out.get(n) ?? []).filter((e) => !e.typeOnly && e.to !== null).map((e) => e.to ?? '');
  const cycles = cyclesOf(prod.map((f) => f.rel), valueNext);
  return { edges, out, inbound, entries, reached, cycles };
}
