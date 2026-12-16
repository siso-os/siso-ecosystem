// Static import/taint closure for --changed, isolation, and graph/js-trace modes; pure barrels prune per symbol.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { lexJs } from '../scan/index.ts';
export interface Closure {
  readonly files: readonly string[]; // the test and every local module it can load, repo-relative posix, sorted
  readonly unresolved: readonly string[];
  readonly reachable: readonly string[]; // symbol-reachable files through pure barrels (for isolation/taint)
  readonly io: string | null;
  readonly spawns: boolean;
  readonly declared: readonly string[];
  readonly envOpaque: boolean;
  readonly env: readonly string[]; // process.env names read anywhere in the reachable closure, sorted
}
export interface Graph {
  readonly closure: (file: string) => Closure;
  readonly text: (file: string) => string;
}
const IO = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(fs|fs\/promises|child_process|worker_threads|cluster|module|sqlite)['"]/;
const SPAWNS = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(child_process|worker_threads|cluster|module|sqlite)['"]/;
export const GLOBAL_IO = /\bprocess\s*\.\s*getBuiltinModule\b|\bfetch\s*\(/;
const COMPUTED = /\b(?:import|require)\s*\(\s*(?!['"])/;
const ENV = /\bprocess\s*(?:\?\.|\.)\s*env\b/g;
function moduleInputs(src: string, file: string) {
  const { code, literals } = lexJs(src, /[jt]sx$/.test(file));
  const names = new Set<string>();
  let opaque = false;
  for (const m of code.matchAll(ENV)) {
    const at = m.index + m[0].length;
    const dot = /^\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/.exec(code.slice(at));
    const literal = /^\s*(?:\?\.)?\[\s*(['"])([A-Za-z_]\w*)\1\s*\]/.exec(src.slice(at));
    const name = dot?.[1] ?? literal?.[2];
    if (name) names.add(name);
    else opaque = true;
  }
  const declared = new Set<string>();
  for (let i = 0; i < literals.length; i += 2) {
    const start = literals[i], end = literals[i + 1];
    if (start === undefined || end === undefined) continue;
    const value = src.slice(start, end);
    if (/(?:^|\/)package\.json$/.test(value)) declared.add('package.json');
    const group = /(?:^|\/)docs\/(proof|receipts|flywheel)(?:\/|$)/.exec(value)?.[1];
    if (group) declared.add(`docs/${group}`);
    // A join('docs', 'receipts', name) or a shared constant for its final directory.
    if (/^(?:proof|receipts|flywheel)$/.test(value)) declared.add(`docs/${value}`);
  }
  return { names, opaque, declared };
}
const CODE = /\.[cm]?[jt]sx?$/;
const NAMED_RE = /(?:^|[\n;])\s*(import|export)\s+(?!type\b)\{([\s\S]*?)\}\s*from\s*['"]([^'"\n]+)['"]/g;
const TYPE_STMT = /(?:^|[\n;])\s*(?:import|export)\s+type\s+(?:\{[\s\S]*?\}|\*\s+as\s+\w+|\w+)\s+from\s*['"][^'"\n]+['"]\s*;?/g;
const ANY_SPEC = new RegExp(
  [
    /\bfrom\s*['"]([^'"\n]+)['"]/.source,
    /\bimport\s*['"]([^'"\n]+)['"]/.source,
    /\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/.source,
    /\bnew\s+URL\(\s*['"]([^'"\n]+)['"]\s*,\s*import\.meta\.url/.source,
  ].join('|'),
  'g',
);
const BARREL_STMT = /^\s*export\s+(?:type\s+)?(?:\{[\s\S]*?\}|\*(?:\s+as\s+\w+)?)\s+from\s*['"][^'"\n]+['"]\s*;?\s*$/gm;
const STAR_EXPORT = /(?:^|[\n;])\s*export\s+\*\s+from\s*['"]([^'"\n]+)['"]/g;
const STAR_AS_EXPORT = /(?:^|[\n;])\s*export\s+\*\s+as\s+(\w+)\s+from\s*['"]([^'"\n]+)['"]/g;
const isFile = (abs: string): boolean => existsSync(abs) && statSync(abs).isFile();
/** A relative specifier resolved to an existing file inside root, as a posix path, or null (bare, node:, outside). */
function resolveSpec(root: string, from: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const abs = join(root, dirname(from), spec);
  for (const cand of [abs, `${abs}.ts`, `${abs}.js`, join(abs, 'index.ts'), join(abs, 'index.js')]) {
    if (!isFile(cand)) continue;
    const rel = relative(root, cand);
    return rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(sep).join('/');
  }
  return null;
}
// Restore only relative path literals. Import examples inside fixture strings must not create dangling edges.
function importSource(src: string, file: string): string {
  const { code, literals } = lexJs(src, /[jt]sx$/.test(file));
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < literals.length; i += 2) {
    const start = literals[i], end = literals[i + 1];
    if (start === undefined || end === undefined || src[start] !== '.') continue;
    parts.push(code.slice(from, start), src.slice(start, end));
    from = end;
  }
  return parts.join('') + code.slice(from);
}
function parseSpecifiers(raw: string): { orig: string; alias: string }[] {
  const out: { orig: string; alias: string }[] = [];
  for (const part of raw.split(',')) {
    const t = part.trim();
    if (!t || /^type\s+/.test(t)) continue;
    const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(t);
    if (m && m[1]) out.push({ orig: m[1], alias: m[2] ?? m[1] });
  }
  return out;
}
interface Barrel {
  readonly named: ReadonlyMap<string, { readonly target: string; readonly imported: string }>;
  readonly starAs: ReadonlyMap<string, string>;
  readonly stars: readonly string[];
}
function parseBarrel(root: string, file: string, src: string): Barrel | null {
  const stripped = importSource(src, file);
  if (stripped.replace(BARREL_STMT, '').trim() !== '') return null;
  const named = new Map<string, { target: string; imported: string }>();
  const starAs = new Map<string, string>();
  const stars: string[] = [];
  for (const m of stripped.matchAll(NAMED_RE)) {
    if (m[1] !== 'export') continue;
    const target = resolveSpec(root, file, m[3] ?? '');
    if (!target) continue;
    for (const s of parseSpecifiers(m[2] ?? '')) named.set(s.alias, { target, imported: s.orig });
  }
  for (const m of stripped.matchAll(STAR_AS_EXPORT)) {
    const target = resolveSpec(root, file, m[2] ?? '');
    if (target && m[1]) starAs.set(m[1], target);
  }
  for (const m of stripped.matchAll(STAR_EXPORT)) {
    const target = resolveSpec(root, file, m[1] ?? '');
    if (target) stars.push(target);
  }
  return { named, starAs, stars };
}
interface Edge { readonly target: string; readonly names: readonly string[] | null }
function parseEdges(root: string, file: string, src: string, missing: Set<string>): Edge[] {
  const resolveEdge = (spec: string): string | null => {
    const target = resolveSpec(root, file, spec);
    if (!target && /^\.{1,2}\//.test(spec)) missing.add(spec);
    return target;
  };
  const clean = importSource(src, file).replace(TYPE_STMT, '');
  const namedByTarget = new Map<string, Set<string>>();
  const opaqueTargets = new Set<string>();
  const consumed = clean.replace(NAMED_RE, (_full, _kw: string, body: string, spec: string) => {
    const target = resolveEdge(spec);
    if (!target) return '';
    const specs = parseSpecifiers(body);
    // Inline type bindings erase to an empty import, which still evaluates the module.
    let set = namedByTarget.get(target);
    if (!set) { set = new Set(); namedByTarget.set(target, set); }
    for (const s of specs) set.add(s.orig);
    return '';
  });
  for (const m of consumed.matchAll(ANY_SPEC)) {
    // A URL may intentionally refer to a directory. Keep file dependencies without declaring it a missing module.
    const target = m[4] ? resolveSpec(root, file, m[4]) : resolveEdge(m[1] ?? m[2] ?? m[3] ?? '');
    if (target) opaqueTargets.add(target);
  }
  const out: Edge[] = [];
  for (const target of opaqueTargets) out.push({ target, names: null });
  for (const [target, names] of namedByTarget) {
    if (!opaqueTargets.has(target)) out.push({ target, names: [...names] });
  }
  return out;
}
/** The first line that makes a module do I/O or import by a computed specifier, skipping `import type` lines. */
function ioInfo(file: string, text: string): { io: string | null; spawns: boolean } {
  let io: string | null = null, spawns = false;
  for (const [i, line] of text.split('\n').entries()) {
    if (/^\s*import\s+type\b/.test(line)) continue;
    const m = IO.exec(line);
    if (m) io ??= `${file}:${i + 1} imports node:${m[1] ?? ''}`;
    if (GLOBAL_IO.test(line)) io ??= `${file}:${i + 1} uses global I/O`;
    if (SPAWNS.test(line) || COMPUTED.test(line)) { spawns = true; io ??= `${file}:${i + 1} imports by a computed specifier`; }
  }
  return { io, spawns };
}
export function makeGraph(root: string): Graph {
  const moduleMemo = new Map<string, ReturnType<typeof moduleInputs>>();
  const texts = new Map<string, string>();
  const edgesMemo = new Map<string, readonly Edge[]>();
  const missing = new Map<string, Set<string>>();
  const barrelMemo = new Map<string, Barrel | null>();
  const memo = new Map<string, Closure>();
  const text = (file: string): string => {
    let t = texts.get(file);
    if (t === undefined) {
      t = existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
      texts.set(file, t);
    }
    return t;
  };
  const edgesOf = (file: string): readonly Edge[] => {
    let e = edgesMemo.get(file);
    if (!e) {
      const specs = new Set<string>();
      e = parseEdges(root, file, text(file), specs);
      edgesMemo.set(file, e);
      missing.set(file, specs);
    }
    return e;
  };
  const barrelOf = (file: string): Barrel | null => {
    if (!barrelMemo.has(file)) barrelMemo.set(file, parseBarrel(root, file, text(file)));
    return barrelMemo.get(file) ?? null;
  };
  const closure = (file: string): Closure => {
    const hit = memo.get(file);
    if (hit) return hit;
    // 1. Runtime load closure: every non-type-only local file Node can load (keeps cache invalidation sound).
    const loaded = new Set<string>();
    const unresolved = new Set<string>();
    const loadStack = [file];
    for (let f = loadStack.pop(); f !== undefined; f = loadStack.pop()) {
      if (loaded.has(f)) continue;
      loaded.add(f);
      if (!CODE.test(f)) continue;
      for (const e of edgesOf(f)) if (!loaded.has(e.target)) loadStack.push(e.target);
      for (const spec of missing.get(f) ?? []) unresolved.add(spec);
    }
    // 2. Symbol-reachable closure through pure barrels for I/O and env taint.
    const seenAll = new Set<string>();
    const seenNames = new Map<string, Set<string>>();
    const env = new Set<string>();
    let envOpaque = false;
    const declared = new Set<string>();
    let io: string | null = null, spawns = false;
    const work: { file: string; names: readonly string[] | null }[] = [{ file, names: null }];
    for (let item = work.pop(); item !== undefined; item = work.pop()) {
      const { file: f, names } = item;
      if (seenAll.has(f) || !CODE.test(f)) continue;
      const barrel = names !== null ? barrelOf(f) : null;
      if (barrel !== null && names !== null) {
        let tracked = seenNames.get(f);
        if (!tracked) { tracked = new Set(); seenNames.set(f, tracked); }
        for (const n of names) {
          if (tracked.has(n)) continue;
          tracked.add(n);
          const direct = barrel.named.get(n);
          if (direct) { work.push({ file: direct.target, names: [direct.imported] }); continue; }
          const ns = barrel.starAs.get(n);
          if (ns) { work.push({ file: ns, names: null }); continue; }
          for (const star of barrel.stars) work.push({ file: star, names: [n] });
        }
        continue;
      }
      seenAll.add(f);
      const src = text(f);
      const info = ioInfo(f, src); io ??= info.io; if (info.spawns) spawns = true;
      const reads = moduleMemo.get(f) ?? moduleInputs(src, f);
      moduleMemo.set(f, reads);
      envOpaque ||= reads.opaque;
      for (const name of reads.declared) declared.add(name);
      for (const name of reads.names) env.add(name);
      for (const e of edgesOf(f)) work.push({ file: e.target, names: e.names });
    }
    const out: Closure = { declared: [...declared].toSorted(), envOpaque, unresolved: [...unresolved].toSorted(),
      files: [...loaded].toSorted(), reachable: [...seenAll].toSorted(), io, spawns, env: [...env].filter(Boolean).toSorted() };
    memo.set(file, out);
    return out;
  };
  return { closure, text };
}
