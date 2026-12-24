// Files nobody reaches, exports nobody takes and packages nobody lists, by the rules of knip 6 and in its words, from the module graph
// and the names that the one-pass program holds. Whatever this cannot tell apart as knip does lands in `ask`: then knip is to be asked,
// and nothing here is a finding. The rules are the caller's knip.json; the roots its scripts and workflows start are given.
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path/posix';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import type { ModuleGraph } from './graph.api.ts';

export interface KnipRules {
  readonly entry: readonly string[]; readonly project: readonly string[]; readonly ignore: readonly string[];
  readonly ignoreDependencies: readonly string[]; readonly ignoreBinaries: readonly string[];
  readonly ignoreIssues: Readonly<Record<string, readonly string[]>>;
}
export type Unused = 'files' | 'exports' | 'types' | 'enumMembers' | 'duplicates' | 'unlisted' | 'unresolved' | 'binaries';
/** `names`: one, or for duplicates every name of the same thing. `at`: how many bytes into the file it stands, 0 when that is not known. */
export interface UnusedHere { readonly file: string; readonly type: Unused; readonly names: readonly string[]; readonly at: number }
/** `commands`: the files that start programs, with a key of file and commands: what knip says of those is remembered, not worked out. */
export interface UnusedFound { readonly found: readonly UnusedHere[]; readonly ask: readonly string[]; readonly commands: ReadonlyMap<string, string> }

const LISTS = ['entry', 'project', 'ignore', 'ignoreDependencies', 'ignoreBinaries'] as const;
const texts = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** knip.json, or why its rules are not the ones known here. */
export function readRules(text: string): KnipRules | { readonly why: string } {
  const v = parseJson(text);
  if (!isRecord(v)) return { why: 'knip.json is no object' };
  const other = Object.keys(v).find((k) => k !== '$schema' && k !== 'ignoreIssues' && !LISTS.some((l) => l === k));
  if (other !== undefined) return { why: `knip.json has ${other}` };
  const list = (k: string): readonly string[] => { const l = v[k] ?? []; if (texts(l)) return l; throw new Error(`knip.json: ${k} is no list of names`); };
  const [entry, project, ignore, ignoreDependencies, ignoreBinaries] = [list('entry'), list('project'), list('ignore'), list(LISTS[3]), list(LISTS[4])];
  const issues = v['ignoreIssues'] ?? {}, ignoreIssues: Record<string, readonly string[]> = {};
  if (!isRecord(issues)) return { why: 'knip.json has another ignoreIssues' };
  for (const [k, l] of Object.entries(issues)) { if (!texts(l)) return { why: 'knip.json has another ignoreIssues' }; ignoreIssues[k] = l; }
  const odd = [...entry, ...project, ...ignore, ...Object.keys(ignoreIssues)].find((g) => !/^[\w./*-]+$/.test(g));
  if (odd !== undefined) return { why: `knip.json has the pattern ${odd}` };
  const word = [...ignoreDependencies, ...ignoreBinaries].find((w) => !/^[\w./@-]+$/.test(w));
  if (word !== undefined) return { why: `knip.json leaves out ${word}` };
  return { entry, project, ignore, ignoreDependencies, ignoreBinaries, ignoreIssues };
}

const pattern = (g: string): RegExp => {
  const one = (m: string): string => m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : m === '*' ? '[^/]*' : `\\${m}`;
  return new RegExp(`^${g.replaceAll(/\*\*\/|\*\*|\*|[.]/g, one)}$`);
};
const matcher = (l: readonly string[]): ((f: string) => boolean) => { const r = l.map(pattern); return (f) => r.some((x) => x.test(f)); };

type Kind = 'exports' | 'types' | 'enumMembers';
/** What one file gives and takes. Files are the ones the graph says a word means; `outside`: words that mean no file. */
interface Facts {
  readonly gives: Map<string, { kind: Kind; at: number }>; readonly keep: Set<string>;
  /** Names that another name of the file shows: by its type, or as its value. */
  readonly shownBy: Map<string, Set<string>>;
  readonly takes: [file: string, name: string][]; readonly on: [name: string, file: string, there: string][]; readonly allOn: string[];
  readonly reaches: Set<string>; readonly outside: Set<string>; readonly twice: string[];
  /** `import * as local`: held (n), handed on whole (p), a name taken through it (q). */
  readonly whole: [file: string, local: string, how: string][]; readonly lazy: string[]; readonly odd: string[]; readonly commands: string[];
  /** Places named by a URL that does not say which file: a folder, or a name without its ending. */
  readonly places: string[];
}

function readNames(graph: ModuleGraph, names: string): Map<string, Facts> {
  const means = new Map<string, Map<string, string>>(), all = new Map<string, Facts>();
  for (const e of graph.edges) { let m = means.get(e.from); if (!m) means.set(e.from, m = new Map()); m.set(e.spec, e.to); }
  let x: Facts | undefined, to: Map<string, string> | undefined;
  const need = <T>(v: T | undefined): T => { if (v === undefined) throw new Error('the program gave names in another shape'); return v; };
  for (const line of names.split('\n')) {
    if (line === '') continue;
    const w = line.split('\t'), k = w[0], a = need(w[1]);
    if (k === 'f') {
      x = { gives: new Map(), keep: new Set(), shownBy: new Map(), takes: [], on: [], allOn: [], reaches: new Set(), outside: new Set(), twice: [],
        whole: [], lazy: [], odd: [], commands: [], places: [] };
      all.set(a, x);
      to = means.get(a);
      continue;
    }
    const at = need(x), file = k === 'r' ? to?.get(need(w[2])) : to?.get(a);
    if (k === 'm') { if (file === undefined) at.outside.add(a); else at.reaches.add(file); }
    else if (k === 'u') { if (file !== undefined) at.takes.push([file, need(w[2])]); }
    else if (k === 'e') {
      at.gives.set(a, { kind: w[2] === 'v' ? 'exports' : w[2] === 'e' ? 'enumMembers' : 'types', at: Number(w[3]) });
      if (w[4] === '1') at.keep.add(a);
    } else if (k === 'i') { let s = at.shownBy.get(a); if (!s) at.shownBy.set(a, s = new Set()); s.add(need(w[2])); }
    else if (k === 'r') { if (file !== undefined) at.on.push([a, file, need(w[3])]); }
    else if (k === 's') { if (file !== undefined) at.allOn.push(file); }
    else if (k === 'n' || k === 'p' || k === 'q') { if (file !== undefined) at.whole.push([file, need(w[2]), k]); }
    else if (k === 'l') { if (file !== undefined) at.lazy.push(file); }
    else if (k === 'z') { if (file !== undefined) at.odd.push(file); }
    else if (k === 'c') at.commands.push(a);
    else if (k === 'w') at.places.push(a);
    else if (k === 'd') at.twice.push(a);
    else throw new Error('the program gave names in another shape');
  }
  if (all.size !== graph.files.length) throw new Error('the program gave names of other files');
  return all;
}

const push = <K, V>(m: Map<K, V[]>, k: K, v: V): void => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
/** An import of these that means no file is no finding of knip's. */
const NOT_CODE = /\.(?:json|css|svg|png|html|wasm|sql|md|txt)$/;
const ENDS = ['.ts', '.tsx', '.mts'];
const TOOLS = ['knip', 'typescript', 'node', 'bun', 'deno'];
const packageOf = (s: string): string => s.split('/').slice(0, s.startsWith('@') ? 2 : 1).join('/');

/** `started`: files that scripts and workflows start. `hidden`: files git leaves out, which knip does not find by a pattern either. */
export function unused(graph: ModuleGraph, names: string, rules: KnipRules, started: Iterable<string>, hidden: ReadonlySet<string> = new Set()): UnusedFound {
  const facts = readNames(graph, names), ask: string[] = [], none = (f: string): never => { throw new Error(`no names of ${f}`); };
  const of = (f: string): Facts => facts.get(f) ?? none(f);
  const [byEntry, byProject, left] = [matcher(rules.entry), matcher(rules.project), matcher(rules.ignore)];
  const entries = new Set<string>(), project = new Set<string>();
  for (const f of facts.keys()) if (!hidden.has(f)) { if (byEntry(f)) entries.add(f); if (byProject(f) && !left(f)) project.add(f); }
  const roots = new Set(entries), urls = new Map<string, string[]>();
  for (const f of started) if (facts.has(f)) roots.add(f);
  for (const e of graph.edges) if (e.kind === 'url') push(urls, e.from, e.to);
  /** The module at a path that may name a folder or leave the ending out. */
  const moduleAt = (path: string): string | undefined => {
    const at = path.replace(/\/$/, '');
    return [at, at.replace(/\.([cm]?)js(x?)$/, '.$1ts$2'), at.replace(/\.js$/, '.tsx'), ...ENDS.map((e) => at + e), ...ENDS.map((e) => join(at, `index${e}`))]
      .find((c) => facts.has(c));
  };
  for (const [f, x] of facts) for (const p of x.places) {
    const to = moduleAt(join(dirname(f), p));
    if (to !== undefined) push(urls, f, to);
  }
  /** The modules a command may mean: when one of them comes or goes, knip may say something else of the same words. */
  const meant = (f: string, command: string): string[] => (command.match(/[\w@.-]*[./][\w@./-]*/g) ?? [])
    .flatMap((w) => [moduleAt(join(dirname(f), w)) ?? '', moduleAt(join(w)) ?? '']);

  // Who is reached. A file reached by a URL of a counted file becomes a root; uses in files that do not count reach on, and use nothing.
  const reached = new Set<string>(), counted = new Set([...project, ...roots]), todo = [...roots];
  while (todo.length > 0) {
    const f = todo.pop() ?? '';
    if (reached.has(f) || !facts.has(f)) continue;
    reached.add(f);
    todo.push(...of(f).reaches);
    if (!counted.has(f)) continue;
    for (const t of urls.get(f) ?? []) {
      if (counted.has(t) && roots.has(t)) continue;
      if (!counted.has(t)) reached.delete(t);
      counted.add(t);
      roots.add(t);
      todo.push(t);
    }
  }
  const live = [...reached].filter((f) => counted.has(f));

  // Who takes whom whole, and who gives whose names on.
  const holds = new Map<string, Map<string, { whole: boolean; through: boolean }>>();
  const givenOn = new Map<string, [by: string, name: string | null, there: string | null][]>();
  const imported = new Set<string>(), direct = new Set<string>();
  for (const f of live) {
    const x = of(f);
    for (const t of x.reaches) imported.add(t);
    for (const [t, local, how] of x.whole) {
      let m = holds.get(t);
      if (!m) holds.set(t, m = new Map());
      let h = m.get(local);
      if (!h) m.set(local, h = { whole: false, through: false });
      if (how === 'p') h.whole = true;
      if (how === 'q') h.through = true;
    }
    for (const t of x.lazy) x.takes.push([t, facts.get(t)?.gives.has('default') === true ? 'default' : '*']);
    for (const t of x.odd) if (counted.has(t)) ask.push(`${f} uses ${t} in a way not told apart`);
    for (const [name, t, there] of x.on) {
      if (there === '*' && !roots.has(f) && counted.has(t)) ask.push(`${f} gives ${t} on as ${name}`);
      if (name === there) direct.add(`${t}\0${name}`);
      push(givenOn, t, [f, name, there]);
    }
    for (const t of x.allOn) push(givenOn, t, [f, null, null]);
  }
  /** Whether every `import * as` that shows this name only hands it on: knip then takes nothing for used and nothing for unused. */
  const onlyHanded = (file: string, id: string, went = new Set<string>()): [boolean, string?] => {
    if (went.has(file)) return [false];
    went.add(file);
    let by: string | undefined;
    for (const [local, h] of holds.get(file) ?? []) { if (!h.whole || h.through) return [false, local]; by = local; }
    for (const [f, name, there] of givenOn.get(file) ?? []) {
      if (name !== null && there !== id && there !== '*' || !imported.has(f)) continue;
      const r = onlyHanded(f, name ?? id, went);
      if (!r[0] && r[1] !== undefined) return r;
      by ??= r[1];
    }
    return by === undefined ? [false] : [true, by];
  };
  const neverOpened = (file: string): boolean => {
    const l = [...holds.get(file)?.values() ?? []];
    return l.length > 0 && l.every((h) => h.whole && !h.through);
  };

  // `used`: somebody takes it. `open`: an entry gives it on, so it may be taken from outside. Only a used name keeps the types it shows.
  const used = new Set<string>(), open = new Set<string>(), done = new Map([[used, new Set<string>()], [open, new Set<string>()]]);
  const mark = (file: string, name: string, to: Set<string>, via: 'use' | 'on' | 'all'): void => {
    const x = facts.get(file), key = `${file}\0${name}\0${via}`, was = done.get(to);
    if (!x || !counted.has(file) || was?.has(key) !== false) return; // what a file outside the project gives on, knip never sees
    was.add(key);
    if (via === 'all' && name !== '*' && direct.has(`${file}\0${name}`)) return;
    const next = via !== 'use' && entries.has(file) ? open : to;
    if (name === '*') {
      for (const g of x.gives.keys()) mark(file, g, to, via);
      for (const t of x.allOn) mark(t, '*', next, 'all');
      return;
    }
    to.add(`${file}\0${name}`);
    for (const [n, t, there] of x.on) if (n === name) mark(t, there, next, 'on');
    if (!x.gives.has(name)) for (const t of x.allOn) mark(t, name, next, 'all');
  };
  for (const f of live) {
    const x = of(f);
    for (const [t, name] of x.takes) if (name !== '*' || !neverOpened(t)) mark(t, name, used, 'use');
    if (!roots.has(f)) continue;
    const to = entries.has(f) ? open : used;
    for (const [, t, there] of x.on) mark(t, there, to, 'on');
    for (const t of x.allOn) mark(t, '*', to, 'all');
  }
  const taken = (file: string, name: string, went = new Set<string>()): boolean => {
    if (used.has(`${file}\0${name}`)) return true;
    if (went.has(name)) return false;
    went.add(name);
    const x = of(file);
    for (const by of x.shownBy.get(name) ?? []) if (x.gives.has(by) && taken(file, by, went)) return true;
    return false;
  };

  const found: UnusedHere[] = [], commands = new Map<string, string>();
  const quiet = Object.entries(rules.ignoreIssues).map(([g, types]) => ({ here: pattern(g), types }));
  const say = (file: string, type: Unused, said: readonly string[], at = 0): void => {
    if (!quiet.some((q) => q.types.includes(type) && q.here.test(file))) found.push({ file, type, names: said, at });
  };
  for (const f of project) if (!reached.has(f)) say(f, 'files', [f]);
  const listed = new Set([...rules.ignoreDependencies, ...TOOLS]);
  for (const f of live) {
    const x = of(f);
    if (project.has(f) && !roots.has(f)) for (const [name, g] of x.gives) {
      if (!open.has(`${f}\0${name}`) && !x.keep.has(name) && !taken(f, name) && !onlyHanded(f, name)[0]) say(f, g.kind, [name], g.at);
    }
    if (left(f)) continue;
    if (!roots.has(f) || entries.has(f)) for (const d of x.twice) { const l = d.split('|'); say(f, 'duplicates', l, x.gives.get(l[0] ?? '')?.at); }
    const missing = new Set<string>();
    for (const s of x.outside) {
      if (isBuiltin(s) || s.startsWith('http')) continue;
      if (/^[./]/.test(s)) { if (!NOT_CODE.test(s)) say(f, 'unresolved', [s]); } else if (!listed.has(packageOf(s))) missing.add(packageOf(s));
    }
    for (const s of missing) say(f, 'unlisted', [s]);
    if (x.commands.length > 0) commands.set(f, sha256([f, ...x.commands, ...x.commands.flatMap((c) => meant(f, c))].join('\0')).slice(0, 24));
  }
  return { found, ask, commands };
}
