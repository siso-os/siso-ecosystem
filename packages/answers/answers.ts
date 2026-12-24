// answers: a change touches a pure function: which inputs now get another answer? The old and the new version run against
// each other on inputs made from the function's own types: small ones to the end, then edges, the values that stand in the
// code and their neighbours, and random ones. Nobody writes a test for it, and nobody says where to look.
//   answers.ts [--base <commit>] [--now <commit>] [--ms 4000] [--json] [file[:function]...]
// No file: every .ts file that differs from the base (default: where this branch left origin/main). A function that is
// not pure, or whose input it cannot make, is refused by name. Exit 0 no answer changed, 1 some did, 2 it could not run.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, loadavg } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type ts from 'typescript';
import { mapBounded } from '../contract/contract.api.ts';
import { compareApart, type Said } from './compare.ts';
import { TAME } from './make.ts';
import { changedPart, Reach, toldOf, type Unit } from './reach.ts';
import { both, NoShape, type Shape, shapeOf } from './shape.ts';

/** The files of one version: a commit, or what is on the disk. */
export interface Tree {
  has(path: string): boolean;
  read(path: string): string | undefined;
}
const git = (repo: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } =>
  spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 30 });

const orNothing = <T>(ask: () => T): T | undefined => { try { return ask(); } catch (e) { if ((e as { code?: string }).code) return undefined; throw e; } };
export const diskTree = (repo: string): Tree => ({
  has: (p) => orNothing(() => statSync(join(repo, p)).isFile()) ?? false,
  read: (p) => orNothing(() => readFileSync(join(repo, p), 'utf8')),
});

const blobs = new Map<string, string>();
/** Name and blob of each line git lists. */
const listed = (out: string): (readonly [string, string])[] =>
  out.split('\n').flatMap((l) => { const m = /^\d+ (?:blob )?(\S+)(?: 0)?\t(.*)$/.exec(l); return m?.[1] && m[2] ? [[m[2], m[1]] as const] : []; });
const checkedOut = new Map<string, ReadonlyMap<string, string>>();
/** What the checkout holds right now, by blob: a file nobody touched is read from the disk, not from git. */
function onDisk(repo: string): ReadonlyMap<string, string> {
  const had = checkedOut.get(repo), touched = new Set(had ? [] : git(repo, 'diff-files', '--name-only').stdout.split('\n'));
  const of = had ?? new Map(listed(git(repo, 'ls-files', '-s').stdout).filter(([f]) => !touched.has(f)).map(([f, sha]) => [sha, f]));
  checkedOut.set(repo, of);
  return of;
}
/** Many blobs with one git process. */
function fetchBlobs(repo: string, shas: readonly string[]): void {
  const r = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: `${shas.join('\n')}\n`, maxBuffer: 1 << 30 });
  for (let at = 0; at < r.stdout.length;) {
    const end = r.stdout.indexOf(10, at), [sha = '', , size = ''] = r.stdout.toString('latin1', at, end).split(' '), to = end + 1 + Number(size);
    if (!Number.isInteger(to)) throw new Error(`git has no blob ${sha}`);
    blobs.set(sha, r.stdout.toString('utf8', end + 1, to));
    at = to + 1;
  }
}

export function commitTree(repo: string, rev: string): Tree {
  const r = git(repo, 'ls-tree', '-r', rev), at = new Map(listed(r.stdout)), here = onDisk(repo);
  if (r.status !== 0) throw new Error(`no commit ${rev}: ${r.stderr.trim()}`);
  const place = (p: string): string => p.split('/').slice(0, 2).join('/');
  const read = (p: string): string | undefined => {
    const sha = at.get(p) ?? '', same = here.get(sha);
    if (!sha || blobs.has(sha)) return blobs.get(sha);
    if (same !== undefined) return readFileSync(join(repo, same), 'utf8');
    // One is asked for: its neighbours that are not on the disk either will be, so they come along.
    const more = [...at].filter(([q, x]) => place(q) === place(p) && /\.(?:tsx?|json)$/.test(q) && !here.has(x) && !blobs.has(x)).map(([, x]) => x);
    fetchBlobs(repo, [...new Set([sha, ...more])]);
    return blobs.get(sha);
  };
  return { has: (p) => at.has(p), read };
}

const parsed = new Map<string, ts.SourceFile>();
/** The program one version of `files` makes, read from its tree; what is installed comes from the checkout. */
function programOf(t: typeof ts, repo: string, tree: Tree, files: readonly string[]): ts.Program {
  const inside = (p: string): string | undefined => {
    const r = relative(repo, p);
    return r.startsWith('..') || r.split('/').includes('node_modules') ? undefined : r;
  };
  const has = (p: string): boolean => { const r = inside(p); return r === undefined ? existsSync(p) : tree.has(r); };
  const read = (p: string): string | undefined => { const r = inside(p); return r === undefined ? orNothing(() => readFileSync(p, 'utf8')) : tree.read(r); };
  const up = (d: string): string => (has(join(d, 'tsconfig.json')) || d === repo || d === dirname(d) ? d : up(dirname(d)));
  const root = up(dirname(join(repo, files[0] ?? ''))), json: unknown = t.readConfigFile(join(root, 'tsconfig.json'), read).config ?? {};
  const own = t.parseJsonConfigFileContent(json, { useCaseSensitiveFileNames: true, readDirectory: () => [], fileExists: has, readFile: read }, root).options;
  const options: ts.CompilerOptions = { ...own, strict: true, types: [...new Set([...(own.types ?? []), 'node'])] };
  const host = t.createCompilerHost(options, true);
  host.fileExists = has;
  host.readFile = read;
  host.directoryExists = () => true; // the disk may have no folder that this version had
  host.realpath = (p) => (p.includes('/node_modules/') ? (orNothing(() => realpathSync(p)) ?? p) : p); // a package of the repo's own is a link into it
  host.getSourceFile = (name, how) => {
    const text = read(name), mode = typeof how === 'object' ? how.impliedNodeFormat : undefined;
    const key = `${name}\0${mode ?? ''}\0${inside(name) === undefined ? '' : (text ?? '')}`, had = parsed.get(key);
    if (text === undefined || had) return had;
    const sf = t.createSourceFile(name, text, how, true);
    parsed.set(key, sf);
    return sf;
  };
  return t.createProgram(files.map((f) => join(repo, f)), options, host);
}

export interface Verdict {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly refused?: string;
  readonly fresh?: true;
  /** It was there, and is not any more. */ readonly gone?: true;
  /** The file it stood in before, when a function of this name left one file and came into another. */ readonly from?: string;
  /** Changed code that is no function at the top of a file and that no function here uses: nothing was run. */ readonly unseen?: string;
  readonly said?: Said;
  readonly inputs?: readonly string[];
  readonly note?: string;
}
export interface Side {
  readonly reach: Reach;
  readonly program: ts.Program;
  readonly of: ReadonlyMap<string, Unit>;
}

/** The two reasons that say most: its own before those of what it uses, the short before the long. */
const plain = (why: ReadonlySet<string>): string =>
  [...why].toSorted((a, b) => Number(a.startsWith('uses ')) - Number(b.startsWith('uses ')) || a.length - b.length).slice(0, 2).join('; ');

/** One version of `files`: its program, and what each file declares at its top. */
function sideOf(t: typeof ts, repo: string, tree: Tree, files: readonly string[]): Side {
  const here = files.filter((f) => tree.has(f)), program = programOf(t, repo, tree, here), reach = new Reach(t, program, (sf) => relative(repo, sf.fileName));
  const of = new Map<string, Unit>();
  for (const f of here) for (const u of reach.file(program.getSourceFile(join(repo, f)) ?? fail(f))) of.set(`${f}:${u.name}`, u);
  return { reach, program, of };
}
const fail = (f: string): never => { throw new Error(`${f} is in this version, and TypeScript does not read it`); };

/** The shape of each input of a function; throws NoShape, with the reason, when one cannot be made. */
function inputsOf(t: typeof ts, s: Side, u: Unit): Shape[] {
  const { checker } = s.reach, sig = u.fn && checker.getSignatureFromDeclaration(u.fn);
  if (sig && checker.getNonNullableType(checker.getReturnTypeOfSignature(sig)).getCallSignatures().length) throw new NoShape('its answer is a function');
  const one = (p: ts.ParameterDeclaration): Shape => {
    if (p.dotDotDotToken) throw new NoShape('any number of inputs (...)');
    const shape = shapeOf(t, checker, s.program, checker.getTypeAtLocation(p));
    return p.initializer || p.questionToken ? { k: 'any1', of: [{ k: 'one', of: [undefined] }, shape] } : shape;
  };
  return (u.fn?.parameters ?? []).map(one);
}
/** Inputs that fit both versions: where one takes fewer, those of the other. */
function fitting(p: readonly Shape[], q: readonly Shape[]): Shape[] {
  const longer = p.length > q.length ? p : q;
  return longer.map((x, i) => { const l = p[i], r = q[i]; return l && r ? (both(l, r) ?? noFit()) : x; });
}
const noFit = (): never => { throw new NoShape('an input that is of another type now'); };

/** Everything `u` uses, itself included. */
function closure(u: Unit, into = new Set<Unit>()): Set<Unit> {
  if (into.has(u)) return into;
  into.add(u);
  for (const v of u.uses.keys()) closure(v, into);
  return into;
}
/** The text of a function and of all it uses: equal means that nothing about it changed. */
function textOf(u: Unit): string {
  const text = texts.get(u) ?? [...closure(u)].map((v) => v.at.getText()).toSorted().join('\n');
  texts.set(u, text);
  return text;
}
const texts = new WeakMap<Unit, string>();

/**
 * What left one file and came into another under the same name. First the one that is the same in all it uses, then the one
 * from a file of the same name, then the only one of the name; what is still in doubt stays apart, as gone and new.
 */
function movedOf(old: ReadonlyMap<string, Unit>, neu: ReadonlyMap<string, Unit>): Map<Unit, Unit> {
  const out = new Map<Unit, Unit>(), went = new Set([...old].filter(([key]) => !neu.has(key)).map(([, u]) => u));
  const came = [...neu].filter(([key]) => !old.has(key)).map(([, u]) => u);
  for (const like of [textOf, (u: Unit) => basename(u.file), () => '']) {
    for (const b of came.filter((u) => !out.has(u))) {
      const twin = (u: Unit): boolean => u.kind === b.kind && u.name === b.name && like(u) === like(b);
      const [a, ...others] = [...went].filter(twin), rivals = came.filter((u) => !out.has(u) && twin(u));
      if (!a || (like !== textOf && others.length + rivals.length > 1)) continue;
      out.set(b, a);
      went.delete(a);
    }
  }
  return out;
}

/** The statements of a file that declare nothing. */
function outside(t: typeof ts, side: Side, path: string): string {
  const loose = [t.isExpressionStatement, t.isIfStatement, t.isForOfStatement, t.isTryStatement, t.isBlock], sf = side.program.getSourceFile(path);
  return (sf?.statements ?? []).filter((x) => loose.some((is) => is(x))).map((x) => x.getText(sf)).join('\n');
}
/** What went, and what changed without being part of a function that was looked at. Never left unsaid. */
function unseenOf(t: typeof ts, repo: string, files: readonly string[], old: Side, neu: Side, moved: ReadonlyMap<Unit, Unit>): Verdict[] {
  const came = new Set(moved.values()), looked = new Set<Unit>();
  for (const u of neu.of.values()) if (u.kind === 'function') closure(u, looked);
  const gone = [...old.of].filter(([key, a]) => a.kind === 'function' && !neu.of.has(key) && !came.has(a));
  const values = [...neu.of].filter(([key, b]) => {
    const a = old.of.get(key) ?? moved.get(b);
    return b.kind !== 'function' && !looked.has(b) && (!a || textOf(a) !== textOf(b));
  });
  const tops = files.filter((f) => { const now = outside(t, neu, join(repo, f)); return now && now !== outside(t, old, join(repo, f)); });
  return [
    ...gone.map(([, a]) => ({ file: a.file, name: a.name, line: a.line, gone: true as const })),
    ...values.map(([, b]) => ({ file: b.file, name: b.name, line: b.line, unseen: t.isClassLike(b.at) ? 'a class' : 'a value' })),
    ...tops.map((file) => ({ file, name: '(top of the file)', line: 1, unseen: 'code that runs when the file is loaded' })),
  ];
}

export interface How {
  readonly ms: number; readonly seed?: number; readonly hangMs?: number; readonly stopAtFirst?: boolean; readonly only?: ReadonlySet<string>;
}
type Later = () => Promise<Verdict>;
/** What is to be said of `b`, which was `a`: undefined when nothing about it changed, a run when it takes one to know. */
function judge(t: typeof ts, [old, neu]: readonly [Side, Side], a: Unit | undefined, b: Unit, how: How): Verdict | Later | undefined {
  const at = { file: b.file, name: b.name, line: b.line, ...(a && a.file !== b.file ? { from: a.file } : {}) };
  if (!a) return { ...at, fresh: true };
  if (textOf(a) === textOf(b)) return undefined;
  if (a.kind !== 'function') return { ...at, refused: 'it was no function before' };
  if (b.why.size) return { ...at, refused: plain(b.why) };
  if (a.why.size) return { ...at, refused: `the old version: ${plain(a.why)}` };
  const x = old.reach.slice(a), y = neu.reach.slice(b);
  if (x.js === y.js) return undefined; // only types or comments
  try {
    const p = inputsOf(t, old, a), q = inputsOf(t, neu, b), inputs = fitting(p, q);
    const note = p.length === q.length ? {} : { note: `it took ${p.length} inputs, now ${q.length}` };
    const words = {
      numbers: [...new Set([...y.numbers, ...x.numbers])],
      strings: [...new Set([...y.strings, ...x.strings])],
      regexes: [...new Set([...y.regexes, ...x.regexes])],
      names: [...new Set([...y.names, ...x.names])],
      lists: [...new Set([...y.lists, ...x.lists])],
    };
    const o = toldOf(t, x.whole, changedPart(x.whole, y.whole)), w = toldOf(t, y.whole, changedPart(y.whole, x.whole));
    const both2 = { was: x.js, now: y.js, wasTold: o.js, nowTold: w.js, placed: o.placed && w.placed, writes: x.writes || y.writes, clock: x.clock || y.clock };
    const limits = { ms: how.ms, seed: how.seed ?? 1, hangMs: how.hangMs ?? 3000, stopAtFirst: how.stopAtFirst ?? false };
    return async () => ({ ...at, said: await compareApart({ ...both2, inputs, words, ...limits }), ...note });
  } catch (e) {
    if (e instanceof NoShape) return { ...at, refused: e.message };
    throw e;
  }
}

/** What each changed function of `files` says now, against what it said. `only` names functions; empty means all. */
export async function answers(t: typeof ts, repo: string, was: Tree, now: Tree, files: readonly string[], how: How): Promise<Verdict[]> {
  const old = sideOf(t, repo, was, files), neu = sideOf(t, repo, now, files), moved = movedOf(old.of, neu.of), only = how.only ?? new Set();
  const asked = [...neu.of].filter(([key, b]) => b.kind === 'function' && (!only.size || only.has(key) || only.has(b.name)));
  const judged = asked.map(([key, b]) => judge(t, [old, neu], old.of.get(key) ?? moved.get(b), b, how)).filter((v) => v !== undefined);
  // As many at once as this machine has processors to spare.
  const spare = Math.max(1, Math.min(8, Math.floor(availableParallelism() - (loadavg()[0] ?? 0))));
  const said = await mapBounded(judged, spare, (v) => (typeof v === 'function' ? v() : Promise.resolve(v)));
  return only.size ? said : [...said, ...unseenOf(t, repo, files, old, neu, moved)];
}

const n = (x: number): string => x.toLocaleString('en-US');
type Kind = 'changed' | 'same' | 'untried' | 'refused' | 'new' | 'gone' | 'unseen';
/** The one word for a verdict. What could not be looked at never shares a word with what was found the same. */
export function kindOf(v: Verdict): Kind {
  if (v.fresh) return 'new';
  if (v.gone) return 'gone';
  if (v.unseen) return 'unseen';
  if (!v.said || v.said.broken) return 'refused';
  if (v.said.changed || v.said.hung) return 'changed';
  return v.said.reached === 0 ? 'untried' : 'same';
}
export function tell(v: Verdict): string {
  const at = `${v.file}:${v.line} ${v.name}${v.from ? ` (from ${v.from})` : ''}`, s = v.said, kind = kindOf(v);
  if (kind === 'new') return `new      ${at}: no older one to compare it with`;
  if (kind === 'gone') return `gone     ${at}`;
  if (kind === 'unseen') return `unseen   ${at}: ${v.unseen}, nothing was run`;
  if (!s || kind === 'refused') return `refused  ${at}\n    ${v.refused ?? s?.broken}`;
  if (s.hung) return `CHANGED  ${at}\n    ${s.hung}`;
  const tried = `${n(s.tried)} inputs in ${(s.ms / 1000).toFixed(1)} s${s.level ? `, small ones to the end at level ${s.level}` : ''}`;
  const notes: string[] = v.note ? [v.note] : [];
  if (s.tame) notes.push(`neither version answers on ${s.tame}, so no number above ${TAME} was tried`);
  if (s.threw > s.tried / 2) notes.push(`both versions threw on ${Math.round((100 * s.threw) / s.tried)}% of them`);
  if (s.zero) notes.push(`${n(s.zero)} differ only in 0 and -0`);
  if (s.unsure) notes.push(`${n(s.unsure)} could not be settled`);
  let head = `same     ${at}: ${tried}${s.reached === undefined ? '' : `, ${n(s.reached)} came to the changed code`}`;
  if (kind === 'untried') head = `UNTRIED  ${at}: none of ${tried} came to the changed code, so this says nothing`;
  if (kind === 'changed') head = `CHANGED  ${at}: ${n(s.changed)} of ${tried}${s.plain ? '' : ', only with NaN, Infinity or -0 in them'}`;
  const shown = s.examples.flatMap((e) => [`    ${e.input}`, `        was  ${e.was}`, `        now  ${e.now}`]);
  return [head, ...shown, ...(notes.length ? [`    (${notes.join('; ')})`] : [])].join('\n');
}

/** TypeScript as a library: the repo's own, else the copy the prover's tools bring. */
export function compiler(repo: string): typeof ts {
  const why: string[] = [];
  for (const from of [join(repo, 'package.json'), import.meta.url]) {
    const t = orNothing(() => createRequire(from)('typescript') as typeof ts);
    if (typeof t?.createProgram === 'function') return t;
    why.push(t ? `the one near ${from} is no library` : `none near ${from}`);
  }
  throw new Error(`no TypeScript library here, npm ci: ${why.join('; ')}`);
}

const NO_RULE = /\.d\.ts$|\.(test|spec|nightly|integration)\.ts$|(^|\/)fixtures\//;
/** The files that differ from `start` and hold rules. */
function changedFiles(repo: string, start: string, to: string | undefined): string[] {
  const d = git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=AMD', start, ...(to ? [to] : []), '--', '*.ts');
  if (d.status !== 0) throw new Error(d.stderr.trim());
  return d.stdout.split('\n').filter((f) => f && !NO_RULE.test(f));
}
async function run(args: string[], cwd: string): Promise<number> {
  const flag = (name: string): string | undefined => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : undefined);
  const base = flag('--base'), to = flag('--now'), ms = Number(flag('--ms') ?? 4000), t0 = performance.now();
  const repo = git(cwd, 'rev-parse', '--show-toplevel').stdout.trim();
  if (!repo) throw new Error('not in a git repository');
  const start = git(repo, 'rev-parse', '--verify', `${base ?? git(repo, 'merge-base', 'origin/main', to ?? 'HEAD').stdout.trim()}^{commit}`).stdout.trim();
  if (!start) throw new Error(`no commit ${base ?? 'where this branch left origin/main'}: give --base <commit>`);
  const parts = args.filter((a) => !a.startsWith('--')).map((a) => /^(.*?\.tsx?)(:.*)?$/.exec(a) ?? [a, a]);
  const named = parts.map(([, file = '', name = '']) => [relative(repo, resolve(cwd, file)), name] as const);
  const only = new Set(named.filter(([, name]) => name).map(([file, name]) => file + name));
  const files = named.length ? [...new Set(named.map(([file]) => file))] : changedFiles(repo, start, to);
  const now = to ? commitTree(repo, to) : diskTree(repo);
  const found = files.length ? await answers(compiler(repo), repo, commitTree(repo, start), now, files, { ms, only }) : [];
  const count = (k: Kind): number => found.filter((v) => kindOf(v) === k).length;
  const looked = `${count('changed')} changed, ${count('same')} the same as far as tried, ${count('untried')} never came to the change`;
  const not = `${count('refused')} refused, ${count('new')} new, ${count('gone')} gone, ${count('unseen')} unseen`;
  const sum = `answers: ${looked}, ${not}, ${files.length} files, ${((performance.now() - t0) / 1000).toFixed(1)} s`;
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(found)}\n` : `${[...found.map(tell), sum].join('\n')}\n`);
  return count('changed') ? 1 : 0;
}
export async function answersMain(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  return run([...argv], cwd).catch((e: unknown) => {
    process.stderr.write(`answers: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  });
}

if (import.meta.main) process.exitCode = await answersMain(process.argv.slice(2));
