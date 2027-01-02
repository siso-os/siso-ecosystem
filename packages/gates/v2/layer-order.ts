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
const BUILD_DIR_RE = /^(?:dist|build|lib|out)\//;
const DECL_FILE_RE = /\.d\.[cm]?ts$/;
const EXPORT_CONDITIONS: readonly string[] = ['import', 'module', 'default', 'require', 'node', 'types'];
const MAX_EXTENDS_DEPTH = 16;

function parseJsonc(raw: string): unknown {
  let noComments = '';
  let inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? '';
    if (inStr) {
      noComments += ch;
      if (ch === '\\' && i + 1 < raw.length) noComments += raw[++i] ?? '';
      else if (ch === '"') inStr = false;
    } else if (ch === '"') { inStr = true; noComments += ch; }
    else if (ch === '/' && raw[i + 1] === '/') {
      const end = raw.indexOf('\n', i + 2);
      if (end < 0) break;
      noComments += '\n';
      i = end;
    } else if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
    } else noComments += ch;
  }
  let clean = '';
  inStr = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i] ?? '';
    if (inStr) {
      clean += ch;
      if (ch === '\\' && i + 1 < noComments.length) clean += noComments[++i] ?? '';
      else if (ch === '"') inStr = false;
    } else if (ch === '"') { inStr = true; clean += ch; }
    else if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j] ?? '')) j++;
      if (noComments[j] !== '}' && noComments[j] !== ']') clean += ch;
    } else clean += ch;
  }
  return parseJson(clean);
}
function readJsoncCached(repo: string, rel: string, cache: Map<string, unknown>): unknown {
  if (cache.has(rel)) return cache.get(rel);
  const full = join(repo, rel);
  let val: unknown = null;
  if (existsSync(full)) {
    try { val = parseJsonc(readFileSync(full, 'utf8')); }
    catch { val = null; }
  }
  cache.set(rel, val);
  return val;
}
interface PatternRule {
  readonly key: string; readonly star: number; readonly pre: string; readonly post: string; readonly targets: readonly string[];
}
function sortPatternRules(rules: PatternRule[]): PatternRule[] {
  return rules.toSorted((a, b) => {
    if ((a.star < 0) !== (b.star < 0)) return a.star < 0 ? -1 : 1;
    return b.pre.length - a.pre.length || b.post.length - a.post.length;
  });
}
function matchRule(spec: string, rule: PatternRule): string | null {
  if (rule.star < 0) return spec === rule.key ? '' : null;
  if (spec.length < rule.pre.length + rule.post.length) return null;
  return spec.startsWith(rule.pre) && spec.endsWith(rule.post) ? spec.slice(rule.pre.length, spec.length - rule.post.length) : null;
}
function makeRule(key: string, targets: readonly string[]): PatternRule {
  const star = key.indexOf('*');
  return { key, star, pre: star < 0 ? key : key.slice(0, star), post: star < 0 ? '' : key.slice(star + 1), targets };
}
function collectExportTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') { out.push(value); return; }
  if (Array.isArray(value)) { for (const item of value) collectExportTargets(item, out); return; }
  if (!isRecord(value)) return;
  for (const cond of EXPORT_CONDITIONS) if (Object.hasOwn(value, cond)) collectExportTargets(value[cond], out);
}
function parseExports(raw: unknown): readonly PatternRule[] {
  if (typeof raw === 'string') return [makeRule('.', [raw])];
  if (!isRecord(raw)) return [];
  const keys = Object.keys(raw);
  if (!keys.some((k) => k.startsWith('.'))) {
    const targets: string[] = [];
    collectExportTargets(raw, targets);
    return targets.length > 0 ? [makeRule('.', targets)] : [];
  }
  const rules: PatternRule[] = [];
  for (const key of keys) {
    const targets: string[] = [];
    collectExportTargets(raw[key], targets);
    if (targets.length > 0) rules.push(makeRule(key, targets));
  }
  return sortPatternRules(rules);
}
interface WorkspaceEntry {
  readonly name: string; readonly prefix: string; readonly dir: string;
  readonly exports: readonly PatternRule[]; readonly module: string | null; readonly main: string | null;
}
interface WorkspaceIndex {
  readonly size: number; readonly byFirst: ReadonlyMap<string, readonly WorkspaceEntry[]>; readonly empty: WorkspaceEntry | null;
}
function workspaceEntries(repo: string, files: readonly string[], jsonCache: Map<string, unknown>): Map<string, WorkspaceEntry> {
  const out = new Map<string, WorkspaceEntry>();
  for (const f of files) {
    if (!f.endsWith('/package.json')) continue;
    const v = readJsoncCached(repo, f, jsonCache);
    if (!isRecord(v) || typeof v['name'] !== 'string') continue;
    const name = v['name'];
    out.set(name, {
      name,
      prefix: `${name}/`,
      dir: posix.dirname(f),
      exports: parseExports(v['exports']),
      module: typeof v['module'] === 'string' ? v['module'] : null,
      main: typeof v['main'] === 'string' ? v['main'] : null,
    });
  }
  return out;
}
function indexWorkspaces(entries: ReadonlyMap<string, WorkspaceEntry>): WorkspaceIndex {
  const byFirst = new Map<string, WorkspaceEntry[]>();
  let empty: WorkspaceEntry | null = null;
  for (const entry of entries.values()) {
    if (entry.name === '') { empty = entry; continue; }
    const slash = entry.name.indexOf('/'), seg = slash < 0 ? entry.name : entry.name.slice(0, slash);
    let list = byFirst.get(seg);
    if (!list) { list = []; byFirst.set(seg, list); }
    list.push(entry);
  }
  return { size: entries.size, byFirst, empty };
}
function resolveTarget(dir: string, target: string, fileSet: ReadonlySet<string>): string | null {
  const norm = posix.normalize(posix.join(dir, target));
  if (norm.startsWith('..') || posix.isAbsolute(norm)) return null;
  const direct = resolveBase(norm, fileSet);
  if (direct !== null) return direct;
  const cleanTarget = posix.normalize(target).replace(/^\.\//, '');
  const srcTarget = cleanTarget.replace(BUILD_DIR_RE, 'src/').replace(/\.d\.([cm]?)ts$/, '.$1ts');
  if (srcTarget === cleanTarget) return null;
  const mapped = posix.normalize(posix.join(dir, srcTarget));
  return mapped.startsWith('..') || posix.isAbsolute(mapped) ? null : resolveBase(mapped, fileSet);
}
function resolveWorkspace(spec: string, ws: WorkspaceIndex, fileSet: ReadonlySet<string>): string | null {
  if (ws.size === 0) return null;
  let match: WorkspaceEntry | null = null, subpath = '';
  if (spec === '') match = ws.empty;
  else if (spec.startsWith('/')) { match = ws.empty; subpath = spec.slice(1); }
  else {
    const slash = spec.indexOf('/'), seg = slash < 0 ? spec : spec.slice(0, slash);
    const candidates = ws.byFirst.get(seg);
    if (!candidates) return null;
    for (const entry of candidates) {
      if (spec === entry.name) { match = entry; subpath = ''; }
      else if (spec.startsWith(entry.prefix)) { match = entry; subpath = spec.slice(entry.prefix.length); }
    }
  }
  if (!match) return null;
  if (match.exports.length > 0) {
    const key = subpath === '' ? '.' : `./${subpath}`;
    for (const rule of match.exports) {
      const mid = matchRule(key, rule);
      if (mid === null) continue;
      for (const t of rule.targets) {
        const hit = resolveTarget(match.dir, rule.star < 0 ? t : t.replace('*', mid), fileSet);
        if (hit !== null) return hit;
      }
    }
  }
  if (subpath === '') {
    if (match.module !== null) {
      const hit = resolveTarget(match.dir, match.module, fileSet);
      if (hit !== null) return hit;
    }
    if (match.main !== null) {
      const hit = resolveTarget(match.dir, match.main, fileSet);
      if (hit !== null) return hit;
    }
    return resolveBase(match.dir, fileSet);
  }
  return resolveBase(posix.join(match.dir, subpath), fileSet);
}
interface TsconfigPaths {
  readonly dir: string; readonly pathsBase: string; readonly baseUrl: string | null;
  readonly rules: readonly PatternRule[]; readonly cache: Map<string, string | null>;
}
function normDir(rel: string): string {
  const d = posix.dirname(rel);
  return d === '.' ? '' : d;
}
function normJoin(base: string, rel: string): string {
  const joined = posix.normalize(posix.join(base, rel));
  return joined === '.' ? '' : joined;
}
function resolveExtendsPath(repo: string, fromDir: string, ext: string): string | null {
  if (!ext.startsWith('.') && !ext.startsWith('/')) return null;
  const base = normJoin(fromDir, ext);
  if (base === '' || base.startsWith('..') || posix.isAbsolute(base)) return null;
  for (const cand of [base, `${base}.json`, `${base}/tsconfig.json`]) {
    if (existsSync(join(repo, cand))) return cand;
  }
  return null;
}
function parsePathRules(raw: Record<string, unknown>): readonly PatternRule[] {
  const rules: PatternRule[] = [];
  for (const [key, val] of Object.entries(raw)) {
    const targets = strings(val);
    if (targets.length > 0) rules.push(makeRule(key, targets));
  }
  return sortPatternRules(rules);
}
function indexTsconfigs(repo: string, files: readonly string[], jsonCache: Map<string, unknown>): Map<string, TsconfigPaths> {
  const resolved = new Map<string, TsconfigPaths>();
  const load = (rel: string, visiting: Set<string>, depth: number): TsconfigPaths | null => {
    if (depth > MAX_EXTENDS_DEPTH || visiting.has(rel)) return null;
    const cached = resolved.get(rel);
    if (cached) return cached;
    const raw = readJsoncCached(repo, rel, jsonCache);
    if (!isRecord(raw)) return null;
    const dir = normDir(rel);
    visiting.add(rel);
    let inheritedBase: string | null = null, inheritedRules: readonly PatternRule[] = [], inheritedPathsBase = dir;
    const ext = raw['extends'];
    const extList = typeof ext === 'string' ? [ext] : strings(ext);
    for (const item of extList) {
      const parentRel = resolveExtendsPath(repo, dir, item);
      if (parentRel === null) continue;
      const parent = load(parentRel, visiting, depth + 1);
      if (!parent) continue;
      if (parent.baseUrl !== null) inheritedBase = parent.baseUrl;
      if (parent.rules.length > 0) { inheritedRules = parent.rules; inheritedPathsBase = parent.pathsBase; }
    }
    visiting.delete(rel);
    const opts = isRecord(raw['compilerOptions']) ? raw['compilerOptions'] : null;
    const ownBase = opts && typeof opts['baseUrl'] === 'string' ? normJoin(dir, opts['baseUrl']) : null;
    const baseUrl = ownBase ?? inheritedBase;
    const rawPaths = opts && isRecord(opts['paths']) ? opts['paths'] : null;
    const rules = rawPaths !== null ? parsePathRules(rawPaths) : inheritedRules;
    const pathsBase = rawPaths !== null ? (ownBase ?? inheritedBase ?? dir) : (ownBase ?? inheritedPathsBase);
    const cfg: TsconfigPaths = { dir, pathsBase, baseUrl, rules, cache: new Map() };
    resolved.set(rel, cfg);
    return cfg;
  };
  const byDir = new Map<string, TsconfigPaths>();
  for (const f of files) {
    if (f !== 'tsconfig.json' && !f.endsWith('/tsconfig.json')) continue;
    const cfg = load(f, new Set(), 0);
    if (cfg) byDir.set(cfg.dir, cfg);
  }
  return byDir;
}
function nearestTsconfig(
  fromDir: string,
  byDir: ReadonlyMap<string, TsconfigPaths>,
  cache: Map<string, TsconfigPaths | null>,
): TsconfigPaths | null {
  if (byDir.size === 0) return null;
  const hit = cache.get(fromDir);
  if (hit !== undefined) return hit;
  let cur = fromDir, found: TsconfigPaths | null = null;
  for (let depth = 0; depth <= fromDir.length; depth++) {
    const cfg = byDir.get(cur);
    if (cfg) { found = cfg; break; }
    if (cur === '') break;
    const parent = posix.dirname(cur);
    cur = parent === '.' || parent === cur ? '' : parent;
  }
  cache.set(fromDir, found);
  return found;
}
function resolveTsconfigAlias(spec: string, cfg: TsconfigPaths, fileSet: ReadonlySet<string>): string | null {
  if (cfg.rules.length === 0) return null;
  const cached = cfg.cache.get(spec);
  if (cached !== undefined) return cached;
  let hit: string | null = null;
  for (const rule of cfg.rules) {
    const mid = matchRule(spec, rule);
    if (mid === null) continue;
    for (const t of rule.targets) {
      const target = rule.star < 0 ? t : t.replace('*', mid);
      const base = posix.normalize(posix.join(cfg.pathsBase, target));
      if (base.startsWith('..') || posix.isAbsolute(base)) continue;
      const cand = resolveBase(base, fileSet);
      if (cand !== null) { hit = cand; break; }
    }
    if (hit !== null) break;
  }
  cfg.cache.set(spec, hit);
  return hit;
}
function stripJsExt(base: string): string {
  if (base.endsWith('.js')) return base.slice(0, -3);
  if (base.endsWith('.mjs') || base.endsWith('.cjs') || base.endsWith('.jsx')) return base.slice(0, -4);
  return base;
}
function resolveBase(base: string, fileSet: ReadonlySet<string>): string | null {
  if (fileSet.has(base)) return base;
  const stem = stripJsExt(base);
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    const cand = `${stem}${ext}`;
    if (fileSet.has(cand)) return cand;
  }
  for (const ext of ['.ts', '.tsx', '.js', '.mts', '.cts', '.mjs', '.cjs']) {
    const cand = `${base}/index${ext}`;
    if (fileSet.has(cand)) return cand;
  }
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
  const codeFiles = files.filter((f) => CODE.test(f)), fileSet = new Set(codeFiles);
  const jsonCache = new Map<string, unknown>();
  const ws = indexWorkspaces(workspaceEntries(repo, files, jsonCache));
  const tsconfigs = indexTsconfigs(repo, files, jsonCache);
  const nearestCache = new Map<string, TsconfigPaths | null>();
  const pkgCache = new Map<string, string | null>();
  const edges: ImportEdge[] = [], exports = new Map<string, Map<string, number>>();
  for (const f of codeFiles) {
    const facts = factsOf(f), rawDir = facts.imports.length > 0 ? posix.dirname(f) : '', fromDir = rawDir === '.' ? '' : rawDir;
    const tsconfig = facts.imports.length > 0 ? nearestTsconfig(fromDir, tsconfigs, nearestCache) : null;
    for (const imp of facts.imports) {
      let to: string | null = null;
      if (imp.spec.startsWith('.')) to = resolveBase(posix.normalize(posix.join(rawDir, imp.spec)), fileSet);
      else {
        if (tsconfig) to = resolveTsconfigAlias(imp.spec, tsconfig, fileSet);
        if (to === null) {
          if (pkgCache.has(imp.spec)) to = pkgCache.get(imp.spec) ?? null;
          else {
            to = resolveWorkspace(imp.spec, ws, fileSet);
            pkgCache.set(imp.spec, to);
          }
        }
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
    'packages/*/app.ts', // the foundation builder bundles this; declaration files (.d.ts/.d.mts/.d.cts) are checked below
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
  return (f) => !f.includes('/') || DECL_FILE_RE.test(f) || isTestFile(f) || named.has(f) || isEntryGlob(f) || dirname(f) === '.';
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
