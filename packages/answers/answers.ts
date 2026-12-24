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
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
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

export const diskTree = (repo: string): Tree => ({
  has: (p) => {
    try {
      return statSync(join(repo, p)).isFile();
    } catch {
      return false;
    }
  },
  read: (p) => {
    try {
      return readFileSync(join(repo, p), 'utf8');
    } catch {
      return undefined;
    }
  },
});

const blobs = new Map<string, string>(),
  listing = /^\d+ (?:blob )?(\S+)(?: 0)?\t(.*)$/;
/** What the checkout holds right now, by blob: a file nobody touched is read from the disk, not from git. */
const checkedOut = new Map<string, ReadonlyMap<string, string>>();
function onDisk(repo: string): ReadonlyMap<string, string> {
  let had = checkedOut.get(repo);
  if (!had) {
    const touched = new Set(git(repo, 'diff-files', '--name-only').stdout.split('\n')),
      of = new Map<string, string>();
    for (const l of git(repo, 'ls-files', '-s').stdout.split('\n')) {
      const m = listing.exec(l);
      if (m?.[1] && m[2] && !touched.has(m[2])) of.set(m[1], m[2]);
    }
    checkedOut.set(repo, (had = of));
  }
  return had;
}
/** Many blobs with one git process. */
function fetchBlobs(repo: string, shas: readonly string[]): void {
  const r = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: `${shas.join('\n')}\n`, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git cat-file failed: ${r.stderr.toString().trim()}`);
  for (let at = 0; at < r.stdout.length;) {
    const end = r.stdout.indexOf(10, at),
      [sha = '', , size = ''] = r.stdout.toString('latin1', at, end).split(' '),
      from = end + 1,
      to = from + Number(size);
    if (!Number.isInteger(to)) throw new Error(`git has no blob ${sha}`);
    blobs.set(sha, r.stdout.toString('utf8', from, to));
    at = to + 1;
  }
}

export function commitTree(repo: string, rev: string): Tree {
  const r = git(repo, 'ls-tree', '-r', rev);
  if (r.status !== 0) throw new Error(`no commit ${rev}: ${r.stderr.trim()}`);
  const at = new Map<string, string>(),
    here = onDisk(repo);
  for (const l of r.stdout.split('\n')) {
    const m = listing.exec(l);
    if (m?.[1] && m[2]) at.set(m[2], m[1]);
  }
  const place = (p: string): string => p.split('/').slice(0, 2).join('/');
  return {
    has: (p) => at.has(p),
    read: (p) => {
      const sha = at.get(p);
      if (!sha) return undefined;
      const had = blobs.get(sha);
      if (had !== undefined) return had;
      const same = here.get(sha);
      if (same !== undefined) {
        const text = readFileSync(join(repo, same), 'utf8');
        blobs.set(sha, text);
        return text;
      }
      // One is asked for: its neighbours that are not on the disk either will be, so they come along.
      const more = [...at].filter(([q, s]) => place(q) === place(p) && /\.(?:tsx?|json)$/.test(q) && !here.has(s) && !blobs.has(s)).map(([, s]) => s);
      fetchBlobs(repo, [...new Set([sha, ...more])]);
      return blobs.get(sha);
    },
  };
}

const parsed = new Map<string, ts.SourceFile>();
/** The program one version of `files` makes, read from its tree; what is installed comes from the checkout. */
function programOf(t: typeof ts, repo: string, tree: Tree, files: readonly string[]): ts.Program {
  const inside = (p: string): string | undefined => {
    const r = relative(repo, p);
    return r.startsWith('..') || isAbsolute(r) || r.split('/').includes('node_modules') ? undefined : r;
  };
  const has = (p: string): boolean => {
    const r = inside(p);
    return r === undefined ? existsSync(p) : tree.has(r);
  };
  const read = (p: string): string | undefined => {
    const r = inside(p);
    if (r !== undefined) return tree.read(r);
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return undefined;
    }
  };
  let config: string | undefined;
  for (let d = dirname(join(repo, files[0] ?? '')); !config; d = dirname(d)) {
    if (has(join(d, 'tsconfig.json'))) config = join(d, 'tsconfig.json');
    if (d === repo || d === dirname(d)) break;
  }
  let own: ts.CompilerOptions = {};
  if (config) {
    const json = t.readConfigFile(config, read);
    own = t.parseJsonConfigFileContent(
      json.config ?? {},
      { useCaseSensitiveFileNames: true, readDirectory: () => [], fileExists: has, readFile: read },
      dirname(config),
    ).options;
  }
  const options: ts.CompilerOptions = {
    ...own,
    noEmit: true,
    strict: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: [...new Set([...(own.types ?? []), 'node'])],
    incremental: false,
    composite: false,
    noLib: false,
    target: t.ScriptTarget.ESNext,
    module: own.module ?? t.ModuleKind.NodeNext,
    moduleResolution: own.moduleResolution ?? t.ModuleResolutionKind.NodeNext,
  };
  delete options.tsBuildInfoFile;
  delete options['configFilePath'];
  const host = t.createCompilerHost(options, true);
  host.fileExists = has;
  host.readFile = read;
  host.directoryExists = () => true; // the disk may have no folder that this version had
  host.realpath = (p) => {
    if (!p.includes('/node_modules/')) return p;
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }; // a package of the repo's own is a link into it
  host.getSourceFile = (name, how) => {
    const text = read(name);
    if (text === undefined) return undefined;
    const r = inside(name),
      key = `${name}\0${typeof how === 'object' ? (how.impliedNodeFormat ?? '') : ''}\0${r === undefined ? '' : text}`;
    let sf = parsed.get(key);
    if (!sf) parsed.set(key, (sf = t.createSourceFile(name, text, how, true)));
    return sf;
  };
  return t.createProgram(
    files.map((f) => join(repo, f)),
    options,
    host,
  );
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

const plain = (why: ReadonlySet<string>): string =>
  [...why]
    .toSorted((a, b) => Number(a.startsWith('uses ')) - Number(b.startsWith('uses ')) || a.length - b.length)
    .slice(0, 2)
    .join('; ');

/** One version of `files`: its program, and what each file declares at its top. */
function sideOf(t: typeof ts, repo: string, tree: Tree, files: readonly string[]): Side {
  const program = programOf(
    t,
    repo,
    tree,
    files.filter((f) => tree.has(f)),
  );
  const reach = new Reach(t, program, (sf) => relative(repo, sf.fileName));
  const of = new Map<string, Unit>();
  for (const f of files) {
    const sf = program.getSourceFile(join(repo, f));
    if (sf) for (const u of reach.file(sf)) of.set(`${f}:${u.name}`, u);
  }
  return { reach, program, of };
}

/** The shape of each input of a function; throws NoShape, with the reason, when one cannot be made. */
function inputsOf(t: typeof ts, s: Pick<Side, 'reach' | 'program'>, u: Unit): Shape[] {
  return (u.fn?.parameters ?? []).map((p) => {
    if (p.dotDotDotToken) throw new NoShape('any number of inputs (...)');
    const shape = shapeOf(t, s.reach.checker, s.program, s.reach.checker.getTypeAtLocation(p));
    return p.initializer || p.questionToken ? { k: 'any1', of: [{ k: 'one', of: [undefined] }, shape] } : shape;
  });
}

/** Everything `u` uses, itself included. */
function closure(u: Unit, into: Set<Unit>): void {
  if (into.has(u)) return;
  into.add(u);
  for (const v of u.uses.keys()) closure(v, into);
}

/**
 * What left one file and came into another under the same name. Where several did, first the one with the same text, then
 * the one from a file of the same name; what is still in doubt stays apart, as gone and new.
 */
function movedOf(old: ReadonlyMap<string, Unit>, neu: ReadonlyMap<string, Unit>): Map<Unit, Unit> {
  const alone = (from: ReadonlyMap<string, Unit>, other: ReadonlyMap<string, Unit>): Map<string, Unit[]> => {
    const by = new Map<string, Unit[]>();
    for (const [key, u] of from) {
      if (other.has(key)) continue;
      const k = `${u.kind} ${u.name}`,
        had = by.get(k);
      if (had) had.push(u);
      else by.set(k, [u]);
    }
    return by;
  };
  const left = alone(old, neu),
    out = new Map<Unit, Unit>();
  for (const [k, came] of alone(neu, old)) {
    const went = new Set(left.get(k) ?? []);
    for (const like of [(u: Unit): string => u.at.getText(), (u: Unit): string => basename(u.file), (): string => '']) {
      for (const b of came) {
        if (out.has(b)) continue;
        const mine = [...went].filter((a) => like(a) === like(b)),
          rivals = came.filter((x) => !out.has(x) && like(x) === like(b));
        const a = mine[0];
        // The same text twice: which of them it was makes no difference to its own text.
        if (!a || (mine.length !== rivals.length && mine.length > 1) || (mine.length > 1 && a.at.getText() !== b.at.getText())) continue;
        if (rivals.length > mine.length) continue;
        out.set(b, a);
        went.delete(a);
      }
    }
  }
  return out;
}

/** What went, and what changed without being part of a function that was looked at. Never left unsaid. */
function unseenOf(
  t: typeof ts,
  repo: string,
  files: readonly string[],
  old: Side,
  neu: Side,
  moved: ReadonlyMap<Unit, Unit>,
  looked: ReadonlySet<Unit>,
  own: (u: Unit) => string,
): Verdict[] {
  const out: Verdict[] = [],
    came = new Set(moved.values());
  for (const [key, a] of old.of) {
    if (!neu.of.has(key) && !came.has(a) && a.kind === 'function') out.push({ file: a.file, name: a.name, line: a.line, gone: true });
  }
  for (const [key, b] of neu.of) {
    if (b.kind === 'function' && !(old.of.get(key) && old.of.get(key)?.kind !== 'function')) continue;
    const a = old.of.get(key) ?? moved.get(b);
    if (looked.has(b) || (a && own(a) === own(b))) continue;
    out.push({ file: b.file, name: b.name, line: b.line, unseen: `${t.isClassLike(b.at) ? 'a class' : 'a value'}, ${a ? 'changed' : 'new'}` });
  }
  for (const f of files) {
    const [before, after] = [old, neu].map((x) => x.program.getSourceFile(join(repo, f))).map((sf) => (sf ? outside(t, sf) : ''));
    if (after && after !== before) out.push({ file: f, name: '(top of the file)', line: 1, unseen: 'code that runs when the file is loaded, changed' });
  }
  return out;
}

/** The statements of a file that declare nothing. */
function outside(t: typeof ts, sf: ts.SourceFile): string {
  return sf.statements
    .filter((x) => t.isExpressionStatement(x) || t.isIfStatement(x) || t.isForOfStatement(x) || t.isTryStatement(x) || t.isBlock(x))
    .map((x) => x.getText(sf))
    .join('\n');
}

/** What each changed function of `files` says now, against what it said. `only` names functions; empty means all. */
export async function answers(
  t: typeof ts,
  repo: string,
  was: Tree,
  now: Tree,
  files: readonly string[],
  how: { ms: number; seed?: number; hangMs?: number; stopAtFirst?: boolean; only?: ReadonlySet<string> },
): Promise<Verdict[]> {
  const side = (tree: Tree): Side => sideOf(t, repo, tree, files);
  const old = side(was),
    neu = side(now),
    out: (Verdict | (() => Promise<Verdict>))[] = [];
  const texts = new Map<Unit, string>(),
    textOf = (v: Unit): string => {
      let x = texts.get(v);
      if (x === undefined) texts.set(v, (x = v.at.getText()));
      return x;
    };
  const own = (u: Unit): string => {
    const seen = new Set<Unit>(),
      parts: string[] = [];
    const go = (v: Unit): void => {
      if (seen.has(v)) return;
      seen.add(v);
      parts.push(textOf(v));
      for (const w of v.uses.keys()) go(w);
    };
    go(u);
    return parts.toSorted().join('\n');
  };
  const moved = movedOf(old.of, neu.of),
    looked = new Set<Unit>();
  for (const [key, b] of neu.of) {
    const a = old.of.get(key) ?? moved.get(b);
    if (b.kind !== 'function' || (a && a.kind !== 'function')) continue;
    if (how.only?.size && !how.only.has(key) && !how.only.has(b.name)) continue;
    for (const u of [a, b]) if (u) closure(u, looked);
    const at = { file: b.file, name: b.name, line: b.line, ...(a && a.file !== b.file ? { from: a.file } : {}) };
    if (!a) {
      out.push({ ...at, fresh: true });
      continue;
    }
    if (own(a) === own(b)) continue;
    const why = b.why.size ? plain(b.why) : a.why.size ? `the old version: ${plain(a.why)}` : '';
    if (why) {
      out.push({ ...at, refused: why });
      continue;
    }
    const x = old.reach.slice(a),
      y = neu.reach.slice(b);
    if (x.js === y.js) continue; // only types or comments
    try {
      const p = inputsOf(t, old, a),
        q = inputsOf(t, neu, b);
      for (const [s, u] of [
        [old, a],
        [neu, b],
      ] as const) {
        const sig = u.fn && s.reach.checker.getSignatureFromDeclaration(u.fn),
          r = sig && s.reach.checker.getNonNullableType(s.reach.checker.getReturnTypeOfSignature(sig));
        if (r?.getCallSignatures().length) throw new NoShape('its answer is a function');
      }
      const inputs = Array.from({ length: Math.max(p.length, q.length) }, (_, i) => {
        const l = p[i],
          r = q[i],
          m = l && r ? both(l, r) : (l ?? r);
        if (!m) throw new NoShape('an input that is of another type now');
        return m;
      });
      const join2 = <T>(l: readonly T[], r: readonly T[]): T[] => [...new Set([...r, ...l])];
      const words = {
        numbers: join2(x.numbers, y.numbers),
        strings: join2(x.strings, y.strings),
        regexes: join2(x.regexes, y.regexes),
        names: join2(x.names, y.names),
        lists: join2(x.lists, y.lists),
      };
      const [o, w] = [toldOf(t, x.whole, changedPart(x.whole, y.whole)), toldOf(t, y.whole, changedPart(y.whole, x.whole))];
      const job = {
        was: x.js,
        now: y.js,
        wasTold: o.js,
        nowTold: w.js,
        placed: o.placed && w.placed,
        inputs,
        words,
        writes: x.writes || y.writes,
        clock: x.clock || y.clock,
        ms: how.ms,
        seed: how.seed ?? 1,
        hangMs: how.hangMs ?? 3000,
        stopAtFirst: how.stopAtFirst ?? false,
      };
      out.push(async () => ({
        ...at,
        said: await compareApart(job),
        ...(p.length !== q.length ? { note: `it took ${p.length} inputs, now ${q.length}` } : {}),
      }));
    } catch (e) {
      if (!(e instanceof NoShape)) throw e;
      out.push({ ...at, refused: e.message });
    }
  }
  if (!how.only?.size) out.push(...unseenOf(t, repo, files, old, neu, moved, looked, own));
  // As many at once as this machine has processors to spare.
  const spare = Math.max(1, Math.min(8, Math.floor(availableParallelism() - (loadavg()[0] ?? 0))));
  return mapBounded(out, spare, (v) => (typeof v === 'function' ? v() : Promise.resolve(v)));
}

const n = (x: number): string => x.toLocaleString('en-US');
export function tell(v: Verdict): string {
  const at = `${v.file}:${v.line} ${v.name}${v.from ? ` (from ${v.from})` : ''}`;
  if (v.gone) return `gone     ${at}`;
  if (v.unseen) return `unseen   ${at}: ${v.unseen}, nothing was run`;
  if (v.fresh) return `new      ${at}: no older one to compare it with`;
  if (v.refused) return `refused  ${at}\n    ${v.refused}`;
  const s = v.said;
  if (!s) return `refused  ${at}`;
  if (s.hung) return `CHANGED  ${at}\n    ${s.hung}`;
  if (s.broken) return `refused  ${at}\n    ${s.broken}`;
  const tried = `${n(s.tried)} inputs in ${(s.ms / 1000).toFixed(1)} s${s.level ? `, small ones to the end at level ${s.level}` : ''}`;
  const notes = [
    v.note,
    s.tame ? `neither version answers on ${s.tame}, so no number above ${TAME} was tried` : '',
    s.threw > s.tried / 2 ? `both versions threw on ${Math.round((100 * s.threw) / s.tried)}% of them` : '',
    s.zero ? `${n(s.zero)} differ only in 0 and -0` : '',
    s.unsure ? `${n(s.unsure)} could not be settled` : '',
  ].filter(Boolean);
  const lines = [
    s.changed
      ? `CHANGED  ${at}: ${n(s.changed)} of ${tried}${s.plain ? '' : ', only with NaN, Infinity or -0 in them'}`
      : s.reached === 0
        ? `UNTRIED  ${at}: none of ${tried} came to the changed code, so this says nothing`
        : `same     ${at}: ${tried}${s.reached === undefined ? '' : `, ${n(s.reached)} came to the changed code`}`,
  ];
  for (const e of s.examples) lines.push(`    ${e.input}`, `        was  ${e.was}`, `        now  ${e.now}`);
  if (notes.length) lines.push(`    (${notes.join('; ')})`);
  return lines.join('\n');
}

/** TypeScript as a library: the repo's own, else the copy the prover's tools bring. */
export function compiler(repo: string): typeof ts {
  const why: string[] = [];
  for (const from of [join(repo, 'package.json'), import.meta.url]) {
    try {
      const t = createRequire(from)('typescript') as typeof ts;
      if (typeof t.createProgram === 'function') return t;
      why.push('it is there, but cannot be used as a library');
    } catch (e) {
      why.push(e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e));
    }
  }
  throw new Error(`no TypeScript library here, npm ci: ${why.join('; ')}`);
}

export async function answersMain(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  const args = [...argv],
    flag = (name: string): string | undefined => {
      const i = args.indexOf(name);
      if (i < 0) return undefined;
      return args.splice(i, 2)[1];
    };
  try {
    const base = flag('--base'),
      to = flag('--now'),
      ms = Number(flag('--ms') ?? 4000),
      json = args.includes('--json');
    const repo = git(cwd, 'rev-parse', '--show-toplevel').stdout.trim();
    if (!repo) throw new Error('not in a git repository');
    const from = git(repo, 'merge-base', base ?? 'origin/main', to ?? 'HEAD').stdout.trim() || base;
    if (!from) throw new Error('no base: give --base <commit>');
    const start = base ? git(repo, 'rev-parse', '--verify', `${base}^{commit}`).stdout.trim() || from : from;
    const named = args.filter((a) => !a.startsWith('--'));
    const only = new Set(
      named
        .filter((a) => /\.tsx?:/.test(a))
        .map((a) => {
          const i = a.lastIndexOf(':');
          return `${relative(repo, resolve(cwd, a.slice(0, i)))}:${a.slice(i + 1)}`;
        }),
    );
    let files = named.map((a) => relative(repo, resolve(cwd, a.replace(/(\.tsx?):.*$/, '$1'))));
    if (!files.length) {
      const d = git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=AMD', start, ...(to ? [to] : []), '--', '*.ts');
      if (d.status !== 0) throw new Error(d.stderr.trim());
      files = d.stdout.split('\n').filter((f) => f && !/\.d\.ts$|\.(test|spec|nightly|integration)\.ts$|(^|\/)fixtures\//.test(f));
    }
    const t0 = performance.now(),
      found = files.length
        ? await answers(compiler(repo), repo, commitTree(repo, start), to ? commitTree(repo, to) : diskTree(repo), [...new Set(files)], { ms, only })
        : [];
    const changed = found.filter((v) => (v.said?.changed ?? 0) > 0 || v.said?.hung).length,
      refused = found.filter((v) => v.refused || v.said?.broken).length,
      fresh = found.filter((v) => v.fresh).length,
      gone = found.filter((v) => v.gone).length,
      unseen = found.filter((v) => v.unseen).length,
      untried = found.filter((v) => v.said && !v.said.changed && !v.said.hung && !v.said.broken && v.said.reached === 0).length;
    if (json) process.stdout.write(`${JSON.stringify(found)}\n`);
    else {
      for (const v of found) process.stdout.write(`${tell(v)}\n`);
      process.stdout.write(
        `answers: ${changed} changed, ${found.length - changed - refused - untried - fresh - gone - unseen} the same as far as tried, ` +
          `${untried} never came to the change, ${refused} refused, ${fresh} new, ${gone} gone, ${unseen} unseen, ` +
          `${files.length} files, ${((performance.now() - t0) / 1000).toFixed(1)} s\n`,
      );
    }
    return changed ? 1 : 0;
  } catch (e) {
    process.stderr.write(`answers: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await answersMain(process.argv.slice(2));
