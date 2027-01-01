// A package counts as wired as soon as one of its files is. This asks file by file, and says where CI should run what it does not run.
//   WIRED                  a workflow step, a `verify*` script or code outside packages/ reaches the module
//   AUDIT_ONLY_NO_HOTPATH  only a command that a person types reaches it: it can report, it can stop nothing
//   MODULE_ORPHAN          no program reaches it: tests at most
// A caller must use a name. A door that re-exports is no caller, an import that is never used is none, and a type import runs nothing.
// Reads files, runs nothing. It cannot see a path that is put together at run time out of more than one variable part.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path/posix';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { auditUnwired, TEST, walkFiles, type Start } from '../unwired-ferraris.ts';

export type ModuleStatus = 'WIRED' | 'AUDIT_ONLY_NO_HOTPATH' | 'MODULE_ORPHAN';
/** The dearest thing it or its helpers in the package do: `network` also covers browsers and benchmarks. */
export type RunCost = 'local' | 'process' | 'network';
export interface ModuleWiring {
  readonly file: string; readonly package: string; readonly status: ModuleStatus; readonly lines: number;
  /** The files that use it, tests left out; for an orphan these are orphans too. */
  readonly callers: readonly string[]; readonly tests: readonly string[]; readonly cost: RunCost;
  /** What starts it today, or for an orphan the program of its package that CI already runs. Null: there is none. */
  readonly entrypoint: string | null;
}
/** A package that only a person runs. */
export interface ShelvedPackage {
  readonly package: string; readonly entrypoint: string | null; readonly tests: readonly string[]; readonly cost: RunCost;
}
export interface ModuleDepthReport {
  readonly schema: 'siso.module-wiring/1'; readonly counts: Readonly<Record<ModuleStatus, number>>;
  readonly modules: readonly ModuleWiring[]; readonly cliOnly: readonly ShelvedPackage[];
}
export type WiringAction = 'wire_pr' | 'wire_trunk' | 'wire_nightly' | 'merge_or_retire';
export interface WiringStep {
  readonly target: string; readonly finding: 'CLI_ONLY_NO_CI' | Exclude<ModuleStatus, 'WIRED'>; readonly action: WiringAction;
  readonly entrypoint: string | null; readonly why: string;
}
export interface CiWiringPlan {
  readonly schema: 'siso.ci-wiring-plan/1'; readonly counts: Readonly<Record<WiringAction, number>>; readonly steps: readonly WiringStep[];
}

const MIN_LINES = 100;
const JS = /\.[cm]?[jt]sx?$/, NOT_A_MODULE = /(?:^|\/)(?:index\.[cm]?[jt]sx?|examples\/.*|test-util\.ts)$|\.api\.ts$|\.fixture\.|\.d\.ts$/;
/** A slash after one of these starts a regular expression; after a value it divides. `<` is left out for the closing tags of JSX. */
const BEFORE_REGEX = /(?:^|[=(,:;!&|?{}[+\-*%~^>\n]|\b(?:return|typeof|case|in|of|do|else|void|delete|await|yield))$/;
const REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
const LINK = /\b(import|export)\s+(type\s+)?((?:[\w$]+\s*,\s*)?(?:\*(?:\s*as\s+[\w$]+)?|\{[^{}]*\}|[\w$]+))\s*from\s*(['"])([^'"\n]+)\4/g;
const LOAD = /\b(?:import|require)\s*\(?\s*(['"])([^'"\n]+)\1/g;
const LIST = /\bexport\s+(?:type\s+)?\{([^{}]*)\}/g;
const DECLARED = /\bexport\s+(?:default\s+|declare\s+|abstract\s+|async\s+)*(const|let|var|function\*?|class|enum|interface|type|namespace)\s+([\w$]+)/g;
const PATH_TEXT = /[\w@./-]+\.(?:[cm]?[jt]sx?|sh)\b/g, MADE = /\b(packages\/[\w./-]*)\$\{[^{}]*\}([\w./-]*\.[cm]?[jt]sx?)\b/g;
const IN_PROSE = /\b(?:packages|bin|skills)\/[\w@./-]+\.(?:[cm]?[jt]sx?|sh)\b/g;
const DEAR = /\bfetch\s*\(|['"]node:(?:https?|http2|net|tls|dgram)['"]|\b(?:chromium|playwright|puppeteer)\b/,
  HEAVY = /['"]node:(?:child_process|worker_threads|cluster)['"]/;
const DEAR_NAME = /(?:^|[-/])(?:bench|soak|fuzz|crater)(?:[-./]|$)/;

const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
const packageOf = (path: string): string | undefined => /^packages\/([^/]+)\/./.exec(path)?.[1];
const has = (text: string, name: string): boolean => new RegExp(`(?<![\\w$])${name.replaceAll('$', '\\$')}(?![\\w$])`).test(text);

interface Lexed {
  /** Without comments. */
  readonly bare: string;
  /** Without comments, strings and regular expressions; what stands in `${}` of a template stays. Same length as the source. */
  readonly code: string;
  readonly literals: readonly { readonly at: number; readonly text: string }[];
}
/** A regular expression that holds a quote must not open a string, so this walks the source instead of matching literals. */
function lex(source: string): Lexed {
  const literals: { at: number; text: string }[] = [], open: { depth: number; from: number }[] = [];
  let bare = '', code = '', i = 0, depth = 0;
  const put = (end: number, keep: 'none' | 'bare' | 'both'): void => {
    const part = source.slice(i, end);
    bare += keep === 'none' ? blank(part) : part;
    code += keep === 'both' ? part : blank(part);
    i = end;
  };
  /** The text of a template up to its end or its next `${`. */
  const template = (from: number, start: number): void => {
    let end = start;
    while (end < source.length && source[end] !== '`' && !source.startsWith('${', end)) end += source[end] === '\\' ? 2 : 1;
    if (source.startsWith('${', end)) { open.push({ depth, from }); depth++; put(end + 2, 'bare'); return; }
    put(Math.min(end + 1, source.length), 'bare');
    literals.push({ at: from, text: source.slice(from, i) });
  };
  while (i < source.length) {
    const c = source[i] ?? '', two = source.slice(i, i + 2);
    if (two === '//' || (i === 0 && two === '#!')) { const end = source.indexOf('\n', i); put(end < 0 ? source.length : end, 'none'); }
    else if (two === '/*') { const end = source.indexOf('*/', i + 2); put(end < 0 ? source.length : end + 2, 'none'); }
    else if (c === "'" || c === '"') {
      let end = i + 1;
      while (end < source.length && source[end] !== c && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
      if (source[end] !== c) { put(i + 1, 'both'); continue; } // an apostrophe in the text of JSX
      literals.push({ at: i, text: source.slice(i, end + 1) });
      put(end + 1, 'bare');
    } else if (c === '`') template(i, i + 1);
    else if (c === '}' && open.at(-1)?.depth === depth - 1) { const from = open.pop()?.from ?? i; depth--; template(from, i + 1); }
    else if (c === '/' && BEFORE_REGEX.test(code.slice(-40).replace(/[ \t]+$/, ''))) {
      REGEX.lastIndex = i;
      const found = REGEX.exec(source)?.[0];
      put(i + (found?.length ?? 1), found === undefined ? 'both' : 'bare');
    }
    else { if (c === '{') depth++; else if (c === '}') depth--; put(i + 1, 'both'); }
  }
  return { bare, code, literals };
}

interface Name { readonly inner: string; readonly outer: string; readonly type: boolean }
/** `{ a, type b as c }` as names inside and outside. */
const namesIn = (list: string): Name[] => list.replace(/[{}]/g, '').split(',').flatMap((raw) => {
  const part = raw.trim(), type = /^type\s+(?!as\b)/.test(part);
  const [inner = '', outer = inner] = part.replace(type ? /^type\s+/ : /^$/, '').split(/\s+as\s+/);
  return inner === '' ? [] : [{ inner, outer, type }];
});
interface Link { readonly kind: string; readonly type: boolean; readonly clause: string; readonly to: string }
interface Module {
  readonly bare: string;
  /** `bare`, and the same without strings, minus imports and export lists: what is left is what runs. */
  readonly body: string; readonly code: string; readonly literals: Lexed['literals'];
  readonly links: readonly Link[]; readonly own: ReadonlySet<string>; readonly runs: boolean; readonly listed: readonly Name[];
}

/** The files a program text uses, resolved name by name through any number of doors. */
function reader(texts: ReadonlyMap<string, string>, aliases: ReadonlyMap<string, string>) {
  const known = [...texts.keys()], cache = new Map<string, Module>();
  const locate = (from: string, spec: string): string | undefined => {
    const base = spec.startsWith('.') ? normalize(join(dirname(from), spec)) : aliases.get(spec) ?? '';
    return [base, base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2'), `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((p) => texts.has(p));
  };
  const parse = (file: string, source: string): Module => {
    const { bare, code, literals } = lex(source), found = Array.from(bare.matchAll(LINK)).filter((m) => /^[ie]/.test(code.slice(m.index)));
    const links = found.flatMap((m): Link[] => {
      const to = locate(file, m[5] ?? '');
      return to === undefined ? [] : [{ kind: m[1] ?? '', type: m[2] !== undefined, clause: m[3] ?? '', to }];
    });
    const without = (text: string, all: readonly RegExpExecArray[]): string =>
      all.reduce((t, m) => t.slice(0, m.index) + blank(m[0]) + t.slice(m.index + m[0].length), text);
    const noLinks = without(bare, found), lists = Array.from(noLinks.matchAll(LIST)).filter((m) => code.startsWith('export', m.index));
    const declared = Array.from(code.matchAll(DECLARED));
    return {
      bare, body: without(noLinks, lists), code: without(without(code, found), lists), literals,
      links, own: new Set([...declared.map((m) => m[2] ?? ''), ...(/\bexport\s+default\b/.test(code) ? ['default'] : [])]),
      runs: declared.some((m) => m[1] !== 'interface' && m[1] !== 'type'), listed: lists.flatMap((m) => namesIn(m[1] ?? '')),
    };
  };
  const moduleOf = (file: string): Module => {
    const made = cache.get(file) ?? parse(file, texts.get(file) ?? '');
    cache.set(file, made);
    return made;
  };
  /** A name that a file is asked for and does not show was still asked of that file. */
  const orFile = (file: string, found: readonly string[]): readonly string[] => (found.length > 0 ? found : [file]);
  /** Where a name that `file` exports is made. */
  const makers = (file: string, name: string, seen = new Set<string>()): string[] => {
    if (seen.has(`${file} ${name}`)) return [];
    seen.add(`${file} ${name}`);
    const m = moduleOf(file);
    if (m.own.has(name)) return [file];
    const found: string[] = [], local = m.listed.find((n) => n.outer === name);
    if (local) {
      const from = m.links.find((l) => l.kind === 'import' && namesIn(l.clause).some((n) => n.outer === local.inner));
      if (!from) return [file];
      const inner = namesIn(from.clause).find((n) => n.outer === local.inner)?.inner ?? '';
      found.push(...orFile(from.to, makers(from.to, inner, seen)));
    }
    for (const l of m.links) {
      if (l.kind !== 'export') continue;
      if (/^\*$/.test(l.clause)) found.push(...makers(l.to, name, seen));
      else if (l.clause.startsWith('*')) { if (has(l.clause, name)) found.push(l.to); }
      else for (const n of namesIn(l.clause)) if (n.outer === name) found.push(...orFile(l.to, makers(l.to, n.inner, seen)));
    }
    return found;
  };
  /** Every name a file exports, for `import * as` and `import()`, which do not list what they take. */
  const shown = (file: string, seen = new Set<string>()): string[] => {
    if (seen.has(file)) return [];
    seen.add(file);
    const m = moduleOf(file);
    return [...m.own, ...m.listed.map((n) => n.outer), ...m.links.filter((l) => l.kind === 'export')
      .flatMap((l) => (l.clause === '*' ? shown(l.to, seen) : l.clause.startsWith('*') ? [] : namesIn(l.clause).map((n) => n.outer)))];
  };
  const isDoor = (file: string): boolean => {
    const m = moduleOf(file);
    return m.own.size === 0 && m.links.some((l) => l.kind === 'export' || m.listed.length > 0);
  };

  return { moduleOf, isDoor, calls(file: string, text?: string): Set<string> {
    const { links } = moduleOf(file), { body, code, literals } = text === undefined ? moduleOf(file) : parse(file, text), out = new Set<string>();
    const take = (to: string, name: string, type: boolean): void => {
      const made = makers(to, name);
      for (const f of orFile(to, made)) if (!type || !moduleOf(f).runs) out.add(f);
    };
    const takeAny = (to: string): void => {
      const used = shown(to).filter((name) => has(code, name));
      if (used.length === 0) out.add(to); else for (const name of used) take(to, name, false);
    };
    if (!JS.test(file)) { for (const [path] of (text ?? texts.get(file) ?? '').matchAll(PATH_TEXT)) if (texts.has(normalize(path)))
          out.add(normalize(path)); return out; }
    for (const l of links) {
      if (l.kind !== 'import') continue;
      const braces = /\{[^{}]*\}/.exec(l.clause)?.[0], first = l.clause.replace(/\{[^{}]*\}/, '').replace(/[\s,]+$/, '');
      for (const n of namesIn(braces ?? '')) if (has(code, n.outer)) take(l.to, n.inner, l.type || n.type);
      if (first.startsWith('*')) { if (!l.type && has(code, /[\w$]+$/.exec(first)?.[0] ?? '*')) takeAny(l.to); }
      else if (first !== '' && has(code, first)) take(l.to, 'default', l.type);
    }
    const loads = Array.from(body.matchAll(LOAD)).filter((m) => /^[ir]/.test(code.slice(m.index)));
    for (const [, , spec = ''] of loads) { const to = locate(file, spec); if (to !== undefined) takeAny(to); }
    // A path in a string starts a file: spawn, new Worker, new URL. Whether it runs cannot be told, so it counts for the module.
    for (const { at, text: literal } of literals) {
      if (/^\s/.test(body.slice(at)) || loads.some((m) => at >= m.index && at < m.index + m[0].length)) continue;
      for (const [path] of literal.matchAll(PATH_TEXT)) for (const p of [normalize(path), normalize(join(dirname(file), path))]) if (texts.has(p)) out.add(p);
      for (const [, head = '', tail = ''] of literal.matchAll(MADE)) for (const p of known) if (p.startsWith(head) && p.endsWith(tail)) out.add(p);
    }
    out.delete(file);
    return out;
  } };
}

/** Which modules of the wired packages at `root` something runs. Throws when nothing is there to read. */
export function scanModuleWiringDepth(root: string): ModuleDepthReport {
  const starts: Start[] = [], packages = auditUnwired(root, new Date(0).toISOString().slice(0, 10), (s) => { starts.push(s); }).packages;
  const texts = new Map(Array.from(walkFiles(root), (f) => [f, readFileSync(join(root, f), 'utf8')] as const));
  const aliases = new Map<string, string>();
  for (const [file, text] of texts) {
    if (basename(file) !== 'package.json' || (dirname(file) !== '.' && !/^packages\/[^/]+$/.test(dirname(file)))) continue;
    const doc = parseJson(text), at = dirname(file);
    if (!isRecord(doc) || typeof doc['name'] !== 'string') continue;
    aliases.set(doc['name'], normalize(join(at, 'index.ts')));
    for (const [table, self] of [['exports', doc['name']], ['imports', '']] as const) {
      const entries = doc[table];
      if (isRecord(entries)) for (const [k, v] of Object.entries(entries))
              if (typeof v === 'string') aliases.set(k.replace(/^\./, self), normalize(join(at, v)));
    }
  }
  const read = reader(texts, aliases), files = [...texts.keys()].filter((f) => JS.test(f) || f.endsWith('.sh'));
  const programs = files.filter((f) => !TEST.test(f)), calls = new Map(programs.map((f) => [f, read.calls(f)]));

  /** What runs from these starts, each with the start that reaches it first. */
  const reach = (from: readonly (readonly [string, Iterable<string>])[]): Map<string, string> => {
    const by = new Map<string, string>(), next: string[] = [];
    const add = (file: string, start: string): void => { if (!by.has(file) && !TEST.test(file)) { by.set(file, start); next.push(file); } };
    for (const [start, used] of from) for (const file of used) add(file, start);
    for (const file of next) for (const to of calls.get(file) ?? []) add(to, by.get(file) ?? file); // the list grows while it is read
    return by;
  };
  // What a program imports or spawns is in its calls already, name by name, so only what a command names is a start.
  const started = (channel: Start['channel']) => starts.filter((s) => s.channel === channel && (s.via === undefined || packageOf(s.file) === undefined))
    .toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .map((s) => ({ file: s.file, uses: [...(packageOf(s.file) === undefined ? [] : [s.file]), ...read.calls(s.file, s.text)] }));
  const inCi = started('ci'), byHand = started('cli'), pair = (s: { file: string; uses: string[] }) => [s.file, s.uses] as const;
  const plugs = texts.has('bin/foundation.ts') ? programs.filter((f) => /^packages\/[^/]+\/app\.ts$/.test(f)) : [];
  const outside = programs.filter((f) => !f.startsWith('packages/') && !f.startsWith('bin/'));
  const skills = existsSync(join(root, 'skills')) ? readdirSync(join(root, 'skills')).map((d) => `skills/${d}/SKILL.md`)
      .filter((f) => existsSync(join(root, f))) : [];
  const hot = reach([...inCi.map(pair), ...plugs.map((f) => [f, [f]] as const), ...outside.map((f) => [f, calls.get(f) ?? []] as const)]);
  const typed = reach([...byHand.map(pair), ...programs.filter((f) => f.startsWith('bin/')).map((f) => [f, calls.get(f) ?? []] as const),
    ...skills.map((f) => [f, Array.from(readFileSync(join(root, f), 'utf8').matchAll(IN_PROSE), ([p]) => p).filter((p) => texts.has(p))] as const)]);

  const callers = new Map<string, string[]>(), tests = new Map<string, string[]>();
  for (const [from, used] of calls) for (const to of used) callers.set(to, [...callers.get(to) ?? [], from]);
  for (const f of files) if (TEST.test(f)) for (const to of read.calls(f)) tests.set(to, [...tests.get(to) ?? [], f]);
  /** Its own cost and that of the helpers in its package that it uses. */
  const costOf = (from: readonly string[]): RunCost => {
    const all = new Set(from);
    let cost: RunCost = 'local';
    for (const f of all) {
      const text = read.moduleOf(f).bare.replace(/\bimport\s+type\b[^;]*;/g, '');
      if (DEAR.test(text) || DEAR_NAME.test(f)) return 'network';
      if (HEAVY.test(text)) cost = 'process';
      for (const to of calls.get(f) ?? []) if (packageOf(to) === packageOf(from[0] ?? '')) all.add(to);
    }
    return cost;
  };
  const inPackage = (name: string): string[] => programs.filter((f) => packageOf(f) === name);
  /** Where CI could call an orphan: a program of its own package, else the program that uses most of the package directly. */
  const hotEntry = (name: string): string | null => {
    const votes = inCi.map(({ file, uses }) => ({ file, own: packageOf(file) === name, hits: uses.filter((f) => packageOf(f) === name).length }));
    const best = votes.filter((v) => v.hits > 0).toSorted((a, b) => Number(b.own) - Number(a.own) || b.hits - a.hits || (a.file < b.file ? -1 : 1))[0];
    return best?.file ?? hot.get(inPackage(name).find((f) => hot.has(f)) ?? '') ?? null;
  };
  /** The command of a package that a person types: its own first, a dispatcher only when there is no other. */
  const typedEntry = (name: string, doors: readonly string[]): string | null => {
    const rank = (d: string): number => (d === `bin/siso-${name}.ts` ? 0 : packageOf(d) === name ? 1
          : d === 'bin/siso.ts' ? 3 : d.startsWith('bin/siso-') ? 2 : 4);
    const own = byHand.map((s) => s.file).filter((f) => packageOf(f) === name);
    return [...new Set([...doors, ...own])].toSorted((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))[0] ?? null;
  };

  const wired = new Set(packages.filter((p) => p.status === 'runtime-plug' || p.status === 'consumer-used').map((p) => p.name));
  const modules = programs.flatMap((file): ModuleWiring[] => {
    const name = packageOf(file) ?? '', lines = (texts.get(file) ?? '').trimEnd().split('\n').length;
    if (!wired.has(name) || !JS.test(file) || NOT_A_MODULE.test(file) || lines <= MIN_LINES || read.isDoor(file)) return [];
    const status: ModuleStatus = hot.has(file) ? 'WIRED' : typed.has(file) ? 'AUDIT_ONLY_NO_HOTPATH' : 'MODULE_ORPHAN';
    return [{
      file, package: name, status, lines, callers: (callers.get(file) ?? []).toSorted(), tests: (tests.get(file) ?? []).toSorted(), cost: costOf([file]),
      entrypoint: hot.get(file) ?? typed.get(file) ?? hotEntry(name),
    }];
  }).toSorted((a, b) => (a.file < b.file ? -1 : 1));
  const cliOnly = packages
    .filter((p) => (p.status === 'unused' || p.status === 'synthetic-only') && p.cli.length > 0)
    .map((p): ShelvedPackage => {
    const entrypoint = typedEntry(p.name, p.cli.filter((c) => JS.test(c) && texts.has(c)));
    const mine = inPackage(p.name).filter((f) => typed.has(f));
    return { package: p.name, entrypoint, tests: files.filter((f) => packageOf(f) === p.name && /\.(?:test|spec)\./.test(f)).toSorted(), cost: costOf(mine) };
  });
  const count = (status: ModuleStatus): number => modules.filter((m) => m.status === status).length;
  return {
    schema: 'siso.module-wiring/1', modules, cliOnly,
    counts: { WIRED: count('WIRED'), AUDIT_ONLY_NO_HOTPATH: count('AUDIT_ONLY_NO_HOTPATH'), MODULE_ORPHAN: count('MODULE_ORPHAN') },
  };
}

const BY_COST: Readonly<Record<RunCost, readonly [WiringAction, string]>> = {
  local: ['wire_pr', 'computes, and reads files at most: cheap enough for every pull request'],
  process: ['wire_trunk', 'starts processes: once per landed change'],
  network: ['wire_nightly', 'network, browser or benchmark: once a night'],
};
const ORDER: readonly WiringAction[] = ['wire_pr', 'wire_trunk', 'wire_nightly', 'merge_or_retire'];

/** Pure: one step for each package and module that CI does not run. What has no test, or no program to run it, is not worth wiring as it is. */
export function buildCiWiringPlan(audit: ModuleDepthReport): CiWiringPlan {
  const step = (target: string, finding: WiringStep['finding'], from: Pick<ShelvedPackage, 'entrypoint' | 'tests' | 'cost'>): WiringStep => {
    const { entrypoint, tests, cost } = from, [action, why] = BY_COST[cost];
    if (tests.length === 0) return { target, finding, action: 'merge_or_retire', entrypoint, why: 'no test uses it: a red result would mean nothing' };
    return entrypoint === null ? { target, finding, action: 'merge_or_retire', entrypoint, why: 'no program could run it' }
          : { target, finding, action, entrypoint, why };
  };
  const steps = [
    ...audit.cliOnly.map((p) => step(`packages/${p.package}`, 'CLI_ONLY_NO_CI', p)),
    ...audit.modules.flatMap((m) => (m.status === 'WIRED' ? [] : [step(m.file, m.status, m)])),
  ].toSorted((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action) || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  const count = (action: WiringAction): number => steps.filter((s) => s.action === action).length;
  return {
    schema: 'siso.ci-wiring-plan/1', steps,
    counts: { wire_pr: count('wire_pr'), wire_trunk: count('wire_trunk'), wire_nightly: count('wire_nightly'), merge_or_retire: count('merge_or_retire') },
  };
}

export function renderCiWiringPlan(plan: CiWiringPlan, format: 'json' | 'markdown'): string {
  if (format === 'json') return `${JSON.stringify(plan, null, 1)}\n`;
  return [
    `${plan.steps.length} to wire or retire: ${ORDER.map((a) => `${plan.counts[a]} ${a}`).join(', ')}`, '',
    '| Target | Finding | Action | Entrypoint | Why |', '|---|---|---|---|---|',
    ...plan.steps.map((s) => `| ${s.target} | ${s.finding} | ${s.action} | ${s.entrypoint ?? '-'} | ${s.why} |`), '',
  ].join('\n');
}
