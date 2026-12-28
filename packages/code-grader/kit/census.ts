// census: the whole-tree side of the connected check. connected-parts asks about parts someone declared; this asks about
// every code file: what do the real starting points load when the program runs, what is loaded only by switched-off or
// hand-run programs, by tools, by types or by tests, and what does nothing load. It uses the same module graph.
// A graph cannot see every caller, so no file is called dead without saying what was not followed: import() of a
// non-literal, import.meta.glob, and a file another file only names in text (a script, a unit file, a spawn argument).
import { existsSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { buildGraph, chainTo, reachFrom } from './graph.ts';
import { lineOf } from './lines.ts';
import { isRecord } from './types.ts';
import type { ImportEdge, SourceFile } from './types.ts';
import { makeFile, readConfig, walkRepo } from './walk.ts';

export interface CensusGroup {
  readonly name: string;
  readonly entrypoints: readonly string[];
}

export interface CensusConfig {
  /** Files production starts. `*` matches within one folder level, `**` across levels. */
  readonly entrypoints: readonly string[];
  /** Other starting points, in order: the first group that reaches a file names its use (`off`, `by-hand`). */
  readonly groups?: readonly CensusGroup[];
  /** Folders holding your own tools: every code file under them is a starting point, as is each file an npm script names. */
  readonly tools?: readonly string[];
  /** Folders whose files are counted. Empty: every code file. */
  readonly scope?: readonly string[];
  readonly exclude?: readonly string[];
  /** `strict` fails when more files than this are loaded only by tests or by nothing. */
  readonly maxUnused?: number;
}

/** `named`: nothing imports it, but a non-test file names it, so check by hand before deleting. */
export type CensusUse = 'production' | (string & {}) | 'tools' | 'types' | 'tests' | 'named' | 'nothing';

export interface CensusFile {
  readonly file: string;
  readonly use: CensusUse;
  readonly namedBy?: string;
}

export interface CensusNote {
  readonly from: string;
  readonly line: number;
  readonly spec: string;
}

export interface CensusReport {
  readonly schema: 'siso.census/1';
  readonly measured: boolean;
  readonly entrypoints: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly files: readonly CensusFile[];
  /** Relative imports that point at no file. */
  readonly broken: readonly CensusNote[];
  /** Imports the graph cannot follow: what they load may look unused. */
  readonly opaque: readonly CensusNote[];
  readonly failures: readonly string[];
  readonly chainFor: (file: string) => readonly string[];
}

const TEST_SIDE = /\.(?:test|spec|test-util)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|__mocks__|fixtures?|__fixtures__|tests?|e2e)\//;
const DECLARATION = /\.d\.[cm]?ts$/;
const CODE_NAME = /[\w.-]+\.(?:tsx?|jsx?|mts|cts|mjs|cjs)\b/g;
// A note that names a script is how that script gets run, so docs count; logs and lock files do not.
const NOT_CALLERS = new Set(['log', 'ndjson', 'lock', 'sha256']);
const OPAQUE = /(?<![\w$.])import\s*\(\s*(?!["'\s)])|\bimport\.meta\.glob\w*\s*\(/g;
const HTML_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

function strings(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.map((x) => x.replace(/^\.\//, '').replace(/\/+$/, '')) : null;
}

/** Reads the census settings, or says what is wrong with them. `entrypoints` is shared with the declared-parts check. */
export function parseCensusConfig(v: unknown): CensusConfig | string {
  if (!isRecord(v)) return 'config must be a JSON object';
  const entrypoints = strings(v['entrypoints']);
  if (entrypoints === null || entrypoints.length === 0) return 'entrypoints must be a non-empty array of paths';
  const groups: CensusGroup[] = [];
  const rawGroups = v['groups'] ?? [];
  if (!Array.isArray(rawGroups)) return 'groups must be an array of { name, entrypoints }';
  for (const g of rawGroups) {
    if (!isRecord(g) || typeof g['name'] !== 'string') return 'each group needs a name and entrypoints';
    const eps = strings(g['entrypoints']);
    if (eps === null) return `group ${g['name']}: entrypoints must be an array of paths`;
    if (['production', 'tools', 'types', 'tests', 'named', 'nothing'].includes(g['name'])) return `group name ${g['name']} is reserved`;
    groups.push({ name: g['name'], entrypoints: eps });
  }
  const lists: { tools?: string[]; scope?: string[]; exclude?: string[] } = {};
  for (const key of ['tools', 'scope', 'exclude'] as const) {
    if (v[key] === undefined) continue;
    const list = strings(v[key]);
    if (list === null) return `${key} must be an array of folders`;
    lists[key] = list;
  }
  const max = v['maxUnused'];
  if (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max < 0)) return 'maxUnused must be a whole number';
  return { entrypoints, groups, ...lists, ...(typeof max === 'number' ? { maxUnused: max } : {}) };
}

function patternOf(p: string): RegExp {
  const body = p.split(/(\*\*\/|\*\*|\*)/).map((part) => (
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  )).join('');
  return new RegExp(`^${body}$`);
}

/** The code files a list of starting points names. An HTML page stands for the scripts it loads. */
function expand(patterns: readonly string[], byRel: ReadonlyMap<string, SourceFile>, failures: string[]): string[] {
  const out = new Set<string>();
  for (const p of patterns) {
    const re = patternOf(p);
    const hits = p.includes('*') ? [...byRel.keys()].filter((rel) => re.test(rel) && !TEST_SIDE.test(rel)) : byRel.has(p) ? [p] : [];
    let found = 0;
    for (const hit of hits) {
      const f = byRel.get(hit);
      if (f === undefined) continue;
      if (f.ext !== 'html') {
        if (f.ts) { out.add(hit); found += 1; }
        continue;
      }
      for (const m of f.text.matchAll(HTML_SCRIPT)) {
        const src = m[1] ?? '';
        const near = posix.join(posix.dirname(hit), src);
        const script = byRel.has(near) ? near : byRel.has(src.replace(/^\//, '')) ? src.replace(/^\//, '') : posix.join(posix.dirname(hit), `.${src}`);
        if (byRel.has(script)) { out.add(script); found += 1; }
      }
    }
    if (found === 0) failures.push(`MISSING_ENTRYPOINT ${p}: no code file matches`);
  }
  return [...out].toSorted();
}

function packageRecord(text: string): unknown {
  try {
    const v: unknown = JSON.parse(text);
    return v;
  } catch (e: unknown) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

function scriptFiles(byRel: ReadonlyMap<string, SourceFile>): string[] {
  const out: string[] = [];
  for (const f of byRel.values()) {
    if (f.base !== 'package.json' || f.kind === 'fixture') continue;
    const pkg = packageRecord(f.text);
    const scripts = isRecord(pkg) ? pkg['scripts'] : undefined;
    if (!isRecord(scripts)) continue;
    const dir = posix.dirname(f.rel);
    for (const s of Object.values(scripts)) {
      if (typeof s !== 'string') continue;
      for (const m of s.matchAll(/[\w./-]+\.[cm]?[jt]sx?\b/g)) {
        const rel = posix.join(dir, m[0]);
        if (byRel.has(rel)) out.push(rel);
      }
    }
  }
  return out;
}

export function censusOf(root: string, files: readonly SourceFile[], config: CensusConfig): CensusReport {
  const all = files.map((f) => (/^[cm]?jsx?$/.test(f.ext) ? makeFile(f.rel, f.text, true) : f));
  const byRel = new Map(all.map((f) => [f.rel, f]));
  const code = all.filter((f) => f.ts && (f.kind === 'prod' || f.kind === 'test'));
  const graph = buildGraph(code, all, (rel) => packageRecord(byRel.get(rel)?.text ?? ''));
  const failures: string[] = [];
  const isTest = (rel: string): boolean => TEST_SIDE.test(rel);

  const prodRoots = expand(config.entrypoints, byRel, failures);
  const groups = (config.groups ?? []).map((g) => ({ name: g.name, roots: expand(g.entrypoints, byRel, failures) }));
  const toolRoots = [
    ...code.filter((f) => !isTest(f.rel) && (config.tools ?? []).some((d) => f.rel === d || f.rel.startsWith(`${d}/`))).map((f) => f.rel),
    ...scriptFiles(byRel).filter((rel) => !isTest(rel)),
  ];
  const running = (e: ImportEdge): boolean => !e.typeOnly && e.to !== null && !isTest(e.to);
  const loaded = reachFrom(graph, prodRoots, running);
  const everyRoot = [...prodRoots, ...groups.flatMap((g) => g.roots), ...toolRoots];
  // In this order: the first that reaches a file names its use.
  const uses: readonly (readonly [string, { readonly parent: ReadonlyMap<string, string | undefined> }])[] = [
    ['production', loaded],
    ...groups.map((g) => [g.name, reachFrom(graph, g.roots, running)] as const),
    ['tools', reachFrom(graph, toolRoots, running)],
    ['types', reachFrom(graph, everyRoot, (e) => e.to !== null && !isTest(e.to))],
    ['tests', reachFrom(graph, code.filter((f) => isTest(f.rel)).map((f) => f.rel), () => true)],
  ];

  const inScope = (rel: string): boolean => {
    const scope = config.scope ?? [];
    return scope.length === 0 || scope.some((d) => rel === d || rel.startsWith(`${d}/`));
  };
  const counted = code.filter((f) => !isTest(f.rel) && !DECLARATION.test(f.rel) && inScope(f.rel));
  const useOf = new Map(counted.map((f) => [f.rel, uses.find(([, r]) => r.parent.has(f.rel))?.[0] ?? 'nothing']));

  // A file the graph never reaches may still be started by name. Only a file that is itself in use can vouch for it.
  const unreached = (use: string | undefined): boolean => use === 'tests' || use === 'nothing';
  const namedIn = new Map<string, string[]>();
  for (const f of all) {
    if (NOT_CALLERS.has(f.ext) || f.kind === 'fixture' || isTest(f.rel) || unreached(useOf.get(f.rel))) continue;
    const text = f.ts ? f.noComments : f.text;
    for (const m of text.matchAll(CODE_NAME)) {
      const list = namedIn.get(m[0]) ?? [];
      if (list.length < 2 && !list.includes(f.rel)) namedIn.set(m[0], [...list, f.rel]);
    }
  }
  const named = new Map<string, string>();
  for (const f of counted) {
    if (useOf.get(f.rel) !== 'nothing') continue;
    const by = namedIn.get(f.base)?.find((x) => x !== f.rel);
    if (by !== undefined) named.set(f.rel, by);
  }
  // What a named file loads is not dead either: it runs whenever the named file does.
  const behind = reachFrom(graph, [...named.keys()].toSorted(), running);
  const census: CensusFile[] = counted.map((f) => {
    const use = useOf.get(f.rel) ?? 'nothing';
    const namedBy = named.get(f.rel) ?? behind.parent.get(f.rel);
    return use !== 'nothing' || namedBy === undefined ? { file: f.rel, use } : { file: f.rel, use: 'named', namedBy };
  }).toSorted((a, b) => (a.file < b.file ? -1 : 1));

  const counts: Record<string, number> = {};
  for (const [name] of uses) counts[name] = 0;
  counts['named'] = 0;
  counts['nothing'] = 0;
  for (const c of census) counts[c.use] = (counts[c.use] ?? 0) + 1;

  const broken: CensusNote[] = [];
  for (const e of [...graph.out.values()].flat()) {
    if (e.to !== null || !e.spec.startsWith('.') || isTest(e.from)) continue;
    const target = posix.join(posix.dirname(e.from), e.spec.replace(/[?#].*$/, ''));
    if (!byRel.has(target) && !existsSync(resolve(root, target))) broken.push({ from: e.from, line: e.line, spec: e.spec });
  }
  const opaque: CensusNote[] = [];
  for (const f of counted) {
    for (const m of f.code.matchAll(OPAQUE)) opaque.push({ from: f.rel, line: lineOf(f, m.index), spec: m[0].replace(/\s+/g, '') });
  }

  const measured = counted.length > 0 && prodRoots.length > 0;
  if (!measured) failures.push('NOT_MEASURED: no code file was counted or no starting point was found, so nothing here is a result');
  for (const b of broken) failures.push(`BROKEN_IMPORT ${b.from}:${b.line} ${b.spec}`);
  const unused = (counts['tests'] ?? 0) + (counts['nothing'] ?? 0);
  if (config.maxUnused !== undefined && unused > config.maxUnused) {
    failures.push(`UNUSED ${unused} files are loaded only by tests or by nothing, ${config.maxUnused} allowed`);
  }
  return {
    schema: 'siso.census/1', measured, entrypoints: prodRoots, counts, files: census, broken, opaque, failures,
    chainFor: (file) => {
      const hit = uses.find(([, r]) => r.parent.has(file));
      return hit === undefined ? [] : chainTo(hit[1], file);
    },
  };
}

export function censusAt(repo: string, config: CensusConfig): CensusReport {
  const root = resolve(repo);
  return censusOf(root, walkRepo(root, [...readConfig(root).exclude, ...(config.exclude ?? [])]), config);
}

const SHOWN = 40;

function listed(title: string, items: readonly string[]): string[] {
  if (items.length === 0) return [];
  const more = items.length > SHOWN ? [`  ... ${items.length - SHOWN} more (--json lists every one)`] : [];
  return [`${title} (${items.length}):`, ...items.slice(0, SHOWN).map((i) => `  ${i}`), ...more];
}

export function formatCensusText(r: CensusReport): string {
  const summary = Object.entries(r.counts).map(([use, n]) => `${n} ${use}`).join(', ');
  const of = (use: string): string[] => r.files.filter((f) => f.use === use).map((f) => (f.namedBy ? `${f.file}  (named in ${f.namedBy})` : f.file));
  return `${[
    `census: ${r.measured ? `${r.files.length} code files: ${summary}` : 'NOT MEASURED'}`,
    ...listed('Loaded by nothing, can be deleted', of('nothing')),
    ...listed('Loaded only by tests', of('tests')),
    ...listed('Not imported but named in text, check by hand', of('named')),
    ...listed('Imports that cannot be followed, so check before deleting', r.opaque.map((o) => `${o.from}:${o.line}`)),
    ...r.failures.map((f) => `FAIL ${f}`),
  ].join('\n')}\n`;
}

/** The report as plain data, for --json. */
export function censusData(r: CensusReport): Omit<CensusReport, 'chainFor'> {
  const { chainFor: _chainFor, ...data } = r;
  return data;
}
