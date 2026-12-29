// Static import/taint closure for --changed, isolation, and graph/js-trace modes; pure barrels prune per symbol.
import { readFileSync, statSync } from 'node:fs';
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
  readonly lex?: (file: string) => ReturnType<typeof lexJs>;
  /** The files whose own code this one can reach, by the names it takes: also through a barrel that has code of its own.
   *  With `by`, only through that one import: its path, and the names taken of it ('*' is all). */
  readonly taken?: (file: string, by?: { readonly spec: string; readonly names: readonly string[] }) => ReadonlySet<string>;
}
type LexResult = ReturnType<typeof lexJs>;
const IO = new RegExp(/(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?/.source
  + /(fs|fs\/promises|child_process|worker_threads|cluster|module|sqlite|net|https?|http2|tls|dns|dns\/promises|dgram|os)['"]/.source);
const SPAWNS = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(child_process|worker_threads|cluster|module|sqlite)['"]/;
export const GLOBAL_IO = /\bprocess\s*\.\s*getBuiltinModule\b|\bfetch\s*\(/;
const COMPUTED = /\b(?:import|require)\s*\(\s*(?!['"])/;
const ENV = /\bprocess\s*(?:\?\.|\.)\s*env\b/g;
function moduleInputs(src: string, file: string, lexed: LexResult = lexJs(src, /[jt]sx$/.test(file))) {
  const { code, literals } = lexed;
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
type ResolveSpec = (from: string, spec: string) => string | null;
// Restore only relative path literals. Import examples inside fixture strings must not create dangling edges.
function importSource(src: string, file: string, lexed: LexResult = lexJs(src, /[jt]sx$/.test(file))): string {
  const { code, literals } = lexed;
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
    const m = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(t);
    // A name in quotes cannot be read here. No export has this one, and an unknown name takes all.
    out.push(m?.[1] ? { orig: m[1], alias: m[2] ?? m[1] } : { orig: '*', alias: '*' });
  }
  return out;
}
interface Barrel {
  readonly named: ReadonlyMap<string, { readonly target: string; readonly imported: string }>;
  readonly starAs: ReadonlyMap<string, string>;
  readonly stars: readonly string[];
  /** Names, or '*', that it passes on from outside the repository, such as a part of Node. */
  readonly foreign: ReadonlySet<string>;
}
/** Is this name one that the barrel's own files do not account for? Then it stands for all of the barrel. */
const unknownTo = ({ stars, foreign }: Barrel, name: string): boolean => stars.length === 0 || foreign.has('*') || foreign.has(name);
function parseBarrel(file: string, stripped: string, resolve: ResolveSpec): Barrel | null {
  return stripped.replace(BARREL_STMT, '').trim() === '' ? reexports(file, stripped, resolve) : null;
}
function reexports(file: string, stripped: string, resolve: ResolveSpec): Barrel {
  const named = new Map<string, { target: string; imported: string }>();
  const starAs = new Map<string, string>();
  const stars: string[] = [], foreign = new Set<string>();
  for (const m of stripped.matchAll(NAMED_RE)) {
    if (m[1] !== 'export') continue;
    const target = resolve(file, m[3] ?? '');
    for (const s of parseSpecifiers(m[2] ?? '')) {
      if (target) named.set(s.alias, { target, imported: s.orig });
      else foreign.add(s.alias);
    }
  }
  for (const m of stripped.matchAll(STAR_AS_EXPORT)) {
    const target = resolve(file, m[2] ?? '');
    if (target && m[1]) starAs.set(m[1], target);
    else if (m[1]) foreign.add(m[1]);
  }
  for (const m of stripped.matchAll(STAR_EXPORT)) {
    const target = resolve(file, m[1] ?? '');
    if (target) stars.push(target);
    else foreign.add('*');
  }
  return { named, starAs, stars, foreign };
}
interface Edge { readonly target: string; readonly names: readonly string[] | null }
function parseEdges(file: string, stripped: string, resolve: ResolveSpec, missing: Set<string>): Edge[] {
  const resolveEdge = (spec: string): string | null => {
    const target = resolve(file, spec);
    if (!target && /^\.{1,2}\//.test(spec)) missing.add(spec);
    return target;
  };
  const clean = stripped.replace(TYPE_STMT, '');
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
    const target = m[4] ? resolve(file, m[4]) : resolveEdge(m[1] ?? m[2] ?? m[3] ?? '');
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
  const lexMemo = new Map<string, LexResult>();
  const importSrcMemo = new Map<string, string>();
  const ioMemo = new Map<string, { io: string | null; spawns: boolean }>();
  const isFileMemo = new Map<string, boolean>();
  const resolveMemo = new Map<string, Map<string, string | null>>();
  const edgesMemo = new Map<string, readonly Edge[]>();
  const missing = new Map<string, Set<string>>();
  const barrelMemo = new Map<string, Barrel | null>();
  const memo = new Map<string, Closure>();
  const isFile = (abs: string): boolean => {
    let hit = isFileMemo.get(abs);
    if (hit === undefined) {
      hit = statSync(abs, { throwIfNoEntry: false })?.isFile() === true;
      isFileMemo.set(abs, hit);
    }
    return hit;
  };
  /** A relative specifier resolved to an existing file inside root, as a posix path, or null (bare, node:, outside). */
  const resolve: ResolveSpec = (from, spec) => {
    if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
    const dir = dirname(from);
    let bySpec = resolveMemo.get(dir);
    if (bySpec === undefined) { bySpec = new Map(); resolveMemo.set(dir, bySpec); }
    if (bySpec.has(spec)) return bySpec.get(spec) ?? null;
    const abs = join(root, dir, spec);
    let resolved: string | null = null;
    for (const cand of [abs, `${abs}.ts`, `${abs}.js`, join(abs, 'index.ts'), join(abs, 'index.js')]) {
      if (!isFile(cand)) continue;
      const rel = relative(root, cand);
      resolved = rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(sep).join('/');
      break;
    }
    bySpec.set(spec, resolved);
    return resolved;
  };
  const text = (file: string): string => {
    let t = texts.get(file);
    if (t === undefined) {
      try { t = readFileSync(join(root, file), 'utf8'); } catch { t = ''; }
      texts.set(file, t);
    }
    return t;
  };
  const lexOf = (file: string): LexResult => {
    let lexed = lexMemo.get(file);
    if (!lexed) {
      lexed = lexJs(text(file), /[jt]sx$/.test(file));
      lexMemo.set(file, lexed);
    }
    return lexed;
  };
  const importSourceOf = (file: string): string => {
    let stripped = importSrcMemo.get(file);
    if (stripped === undefined) {
      stripped = importSource(text(file), file, lexOf(file));
      importSrcMemo.set(file, stripped);
    }
    return stripped;
  };
  const ioOf = (file: string): { io: string | null; spawns: boolean } => {
    let info = ioMemo.get(file);
    if (!info) {
      info = ioInfo(file, text(file));
      ioMemo.set(file, info);
    }
    return info;
  };
  const edgesOf = (file: string): readonly Edge[] => {
    let e = edgesMemo.get(file);
    if (!e) {
      const specs = new Set<string>();
      e = parseEdges(file, importSourceOf(file), resolve, specs);
      edgesMemo.set(file, e);
      missing.set(file, specs);
    }
    return e;
  };
  const barrelOf = (file: string): Barrel | null => {
    if (!barrelMemo.has(file)) barrelMemo.set(file, parseBarrel(file, importSourceOf(file), resolve));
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
          if (unknownTo(barrel, n)) { work.push({ file: f, names: null }); continue; }
          for (const star of barrel.stars) work.push({ file: star, names: [n] });
        }
        continue;
      }
      seenAll.add(f);
      const info = ioOf(f); io ??= info.io; if (info.spawns) spawns = true;
      let reads = moduleMemo.get(f);
      if (!reads) {
        reads = moduleInputs(text(f), f, lexOf(f));
        moduleMemo.set(f, reads);
      }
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
  const takenMemo = new Map<string, ReadonlySet<string>>();
  const partsMemo = new Map<string, { readonly passes: Barrel; readonly own: readonly Edge[]; readonly bare: boolean }>();
  const partsOf = (file: string) => {
    let parts = partsMemo.get(file);
    if (!parts) {
      const stripped = importSourceOf(file), own = stripped.replace(BARREL_STMT, '');
      parts = { passes: reexports(file, stripped, resolve), own: parseEdges(file, own, resolve, new Set()), bare: own.trim() === '' };
      partsMemo.set(file, parts);
    }
    return parts;
  };
  /** `export … from` gives the module itself no name, so its own code cannot use what is passed on: only who asks for the name does. */
  const taken: NonNullable<Graph['taken']> = (file, by) => {
    const key = by ? `${file} ${by.spec} ${by.names.join()}` : file, hit = takenMemo.get(key);
    if (hit) return hit;
    const start = by ? resolve(file, by.spec) : file;
    const own = new Set<string>(), whole = new Set<string>(), asked = new Set<string>();
    const work: Edge[] = start === null ? [] : [{ target: start, names: by?.names ?? null }];
    for (let item = work.pop(); item !== undefined; item = work.pop()) {
      const { target: f, names } = item;
      if (!CODE.test(f) || whole.has(f)) continue;
      if (names === null) {
        whole.add(f);
        own.add(f);
        work.push(...edgesOf(f));
        continue;
      }
      const { passes, own: edges, bare } = partsOf(f);
      if (!bare && !own.has(f)) {
        own.add(f);
        work.push(...edges);
      }
      for (const n of names) {
        if (asked.has(`${n} ${f}`)) continue;
        asked.add(`${n} ${f}`);
        const direct = passes.named.get(n), space = passes.starAs.get(n);
        if (direct) work.push({ target: direct.target, names: [direct.imported] });
        else if (space) work.push({ target: space, names: null });
        else if (n === '*' || (bare && unknownTo(passes, n))) work.push({ target: f, names: null });
        else for (const target of passes.stars) work.push({ target, names: [n] });
      }
    }
    takenMemo.set(key, own);
    return own;
  };
  return { closure, text, lex: lexOf, taken };
}
