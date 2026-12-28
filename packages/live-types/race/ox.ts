// lint_ox.rs against oxlint run cold over the same folders: the way a check runs it today.
//   node ox.ts random <program> <node,script,library> <seed> <edits>   random edits of a small tree full of imports; exit 1 when an answer differed
//   node ox.ts tree <program> <node,script,library> <seed> <edits> <worktree> <config> <folder,...> <pattern,...>   the same in a real
//                                                                      worktree that is there to be written in; it is put back at the end
//   node ox.ts refuses <program> <node,script,library>   trees and configs that it does not know: never an answer from memory
//   node ox.ts cases <program> <node,script,library> [share, as 0/4]   small trees, each edited so that one mistake would show
//   node ox.ts door <siso types' program> <node,script,library> <seed> <edits>   the whole program: two trees at once, types beside, a kill
//   node ox.ts plants <build folder> <node,script,library> <share, as 0/4> <edits>   each mistake planted in lint_ox.rs has to give a wrong answer
// The tree is small so that nearly every edit reaches another file: a ring opens or closes, a name stops or starts to be exported, a file
// takes another's place, a setting or an installed package changes. Two in ten edits are made while the lane is still at work: what it says
// then has to be right for the tree before or after that edit, never for a mix of both.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { field, mapBounded, parseJson } from '../../contract/contract.api.ts';
import { dice } from './kinds.ts';
import { errorsIn, run } from './race.api.ts';
import { clear, end, removeIn, residentsOf, throwaway } from './throwaway.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url)), ROOTS = 'packages,apps', LEFT_OUT = '**/left/**,apps/off';
/** `sub.ts` and `sub/index.ts`, `f0.ts` and `f0.js` stand for each other. `tools` is judged by nobody, and rings go through it. */
const FILES = ['packages/a/f0.ts', 'packages/a/f0.js', 'packages/a/f1.ts', 'packages/a/F2.tsx', 'packages/a/sub/index.ts', 'packages/a/sub.ts',
  'packages/a/left/l0.ts', 'packages/b/index.ts', 'packages/b/b1.api.ts', 'packages/c/index.ts', 'apps/c0.mjs', 'apps/c1.ts', 'apps/off/o.ts', 'apps/s.min.js',
  'tools/t0.ts', 'tools/t1.js'];
/** Git ignores these. An import leads to the first two now and then, and they lead back into the tree. The third lies in a folder that is judged. */
const GEN = ['gen/g0.ts', 'gen/g1.ts'], OLD = 'packages/a/old.ts', IGNORES = 'packages/a/.gitignore', LEAVES = 'node_modules/\n.out/\ngen/\n';
/** In two parts: whole, it would stand in this file as a comment that may hide a ring, and each new import in this repo would have all files judged. */
const OFF = ['oxlint', 'disable-next-line'].join('-');
const say = (line: string): void => { process.stdout.write(`${line}\n`); };
/** `odd`: how often an import leads back in the list; a comment that turns rules off comes a quarter as often. */
interface Dice { readonly rnd: () => number; readonly pick: <T>(all: readonly T[]) => T; odd: number }
function throws(seed: number): Dice {
  const { rnd, pick } = dice(seed);
  return { odd: 0, rnd, pick: (all) => {
    const one = pick(all);
    if (one === undefined) throw new Error('nothing to pick from');
    return one;
  } };
}

/** Mostly one that comes later in the list, so that a ring is an event: while there is one, all files are judged each time. */
function target({ rnd, pick, odd }: Dice, from: string): string {
  const later = FILES.slice(FILES.indexOf(from) + 1);
  return later.length === 0 || rnd() < odd ? pick(FILES) : pick(later);
}
/** How one file names another, or something that is not in the tree. */
function spec({ rnd, pick }: Dice, from: string, to: string): string {
  if (rnd() < 0.12) return pick(['ext', 'ext', './nowhere.ts', 'odd', '@w/b', 'node:fs', 'gives']);
  // While one of these is there, nothing is from memory.
  if (rnd() < 0.003) return relative(dirname(from), pick(['gen/g0', 'gen/g1.ts'])).replace(/^(?!\.)/, './');
  const way = relative(dirname(from), to), path = way.startsWith('.') ? way : `./${way}`, short = path.replace(/\.\w+$/, '');
  const names = [path, path, path, short, `${short}.js`];
  if (to.endsWith('/index.ts')) names.push(dirname(path) === '.' ? './' : dirname(path));
  if (to.startsWith('packages/')) names.push(`~/${to.slice(9)}`, `~/${to.slice(9).replace(/\.\w+$/, '')}`);
  if (to === 'packages/b/index.ts') names.push('@w/b', '@w/b');
  if (to === 'packages/c/index.ts') names.push('foo', 'foo', '~/c/');
  return pick(names);
}

/** One statement and what it lets the file use. */
function statement(d: Dice, from: string, i: number): string {
  const s = spec(d, from, target(d, from)), a = `a${String(i)}`;
  const off = d.rnd() < d.odd / 4 ? `// ${OFF} ${d.pick(['import/no-cycle', 'no-debugger', ''])}\n` : '';
  return off + d.pick([
    `import { v as ${a} } from '${s}';\nuse(${a});`, `import { v as ${a} } from "${s}";\nuse(${a});`,
    `import ${a} from '${s}';\nuse(${a}, ${a}.v);`,
    `import * as ${a} from '${s}';\nuse(${a}.v, ${a}.w, ${a}.ns.v, ${a}.ns.ns.w);`,
    `import { ns as ${a} } from '${s}';\nuse(${a}.v, ${a}.w);`,
    `import type { v as ${a} } from '${s}';\nuse<typeof ${a}>();`, `import { type v as ${a} } from '${s}';\nuse<typeof ${a}>();`,
    `import ${a}, { w as ${a}w } from '${s}';\nuse(${a}, ${a}w);`,
    `import /* from './f1.ts' */ {\n  v as ${a}, // import\n} from\n  '${s}';\nuse(${a});`,
    `import { default as ${a} } from '${s}';\nuse(${a});`, `use(await import('${s}'));`, `import '${s}';`,
  ]);
}
const EXPORTS = (d: Dice, from: string): string[] => {
  const s = (): string => spec(d, from, target(d, from)), out: string[] = [];
  const one = (all: readonly string[]): void => { if (d.rnd() < 0.55) out.push(d.pick(all)); };
  one(['export const v = 1;', `export { v } from '${s()}';`, 'const v = 1;\nexport { v };', 'export type v = 1;']);
  one(['export const w = 2;', 'export function w() { return 2; }']);
  one(['export default 3;', `export { default } from '${s()}';`, 'const z = 3;\nexport default z;', 'export default v;']);
  one([`export * as ns from '${s()}';`, `import * as ns from '${s()}';\nexport { ns };`, `import { ns } from '${s()}';\nexport { ns };`]);
  if (d.rnd() < 0.3) out.push(`export * from '${s()}';`);
  return out;
};
const file = (d: Dice, f: string): string[] => [...Array.from({ length: Math.floor(d.rnd() * 3) }, (_, i) => statement(d, f, i)), ...EXPORTS(d, f)];

/** What is raced: a tree, how it is judged, and one more edit of it. */
interface Raced {
  readonly root: string;
  readonly args: readonly [config: string, roots: string, leftOut: string];
  readonly edit: () => string;
  /** Takes the last edit back. */
  readonly back?: () => string;
  readonly done: () => void;
}

/** The small tree, and every edit of it that there is. */
class World implements Raced {
  readonly args = ['oxlint.json', ROOTS, LEFT_OUT] as const;
  readonly root = throwaway('lint-race-');
  readonly said = new Map<string, string[]>();
  #i = 100;
  #hidden = false;
  #last: readonly [string, string[] | undefined] | undefined;
  readonly #first: ReadonlyMap<string, string[]>;
  readonly #d: Dice;
  readonly #config: string;
  constructor(d: Dice, config: string, files: readonly string[] = FILES) {
    this.#d = d;
    this.#config = config;
    this.put('.gitignore', LEAVES);
    this.put(IGNORES, 'old.ts\n');
    this.put('oxlint.json', config);
    this.put('package.json', '{ "name": "world", "scripts": { "a": "echo \\"name\\": \\"@w/x\\"" } }');
    this.put('packages/b/package.json', '{ "name": "@w/b", "main": "index.ts" }');
    this.settle('./packages/*', './packages/a/f1.ts');
    this.install(true);
    mkdirSync(join(this.root, 'node_modules/@w'));
    symlinkSync('../../packages/b', join(this.root, 'node_modules/@w/b'));
    // One that is linked by another name than its own, and one that is installed and gives it on.
    this.put('packages/c/package.json', '{ "name": "@w/c", "main": "index.ts" }');
    symlinkSync('../packages/c', join(this.root, 'node_modules/foo'));
    this.put('node_modules/gives/package.json', '{ "name": "gives", "main": "i.js" }');
    this.put('node_modules/gives/i.js', "export * from 'foo';\nexport { default } from 'foo';\n");
    if (files.length > 0) for (const f of GEN) this.write(f, file(d, f));
    for (const f of files) if (d.rnd() < 0.8) this.write(f, file(d, f));
    this.git('init', '-q', '--template=');
    if (files.length > 0) { this.git('add', '-A'); this.git('commit', '-qm', 'one'); }
    this.#first = new Map(this.said);
    d.odd = 0.06;
  }
  git(...a: string[]): void {
    execFileSync('git', ['-C', this.root, '-c', 'user.name=r', '-c', 'user.email=r@localhost', ...a]);
  }
  done(): void { clear(this.root); }
  put(f: string, text: string): void {
    mkdirSync(dirname(join(this.root, f)), { recursive: true });
    writeFileSync(join(this.root, f), text);
  }
  write(f: string, said: string[]): void {
    this.#last = [f, this.said.get(f)];
    this.said.set(f, said);
    this.put(f, `${said.join('\n')}\n`);
  }
  settle(all: string, odd: string): void {
    this.put('tsconfig.json', `{ // "paths": {}\n  "compilerOptions": { "allowJs": true, "paths": { "~/*": ["${all}"], "odd": ["${odd}"] } } }`);
  }
  ignore(list: string): string {
    this.put(IGNORES, list);
    this.#hidden = list.includes('f1');
    return `what git ignores: ${list.trim().replace('\n', ' ')}`;
  }
  /** As a package manager does: the new folder is made elsewhere and takes the place of the old one. */
  install(whole: boolean): void {
    const at = join(this.root, 'node_modules/ext');
    this.put('node_modules/.new/package.json', '{ "name": "ext", "main": "i.js" }');
    this.put('node_modules/.new/i.js', `export const v = 1;\n${whole ? 'export default 2;\n' : ''}`);
    if (existsSync(at)) removeIn(this.root, 'node_modules/ext');
    const fresh = join(this.root, 'node_modules/.new');
    renameSync(fresh, at);
  }
  back(): string {
    const [f = '', was] = this.#last ?? [];
    if (was) this.write(f, was);
    else if (this.said.delete(f)) removeIn(this.root, f);
    this.#last = undefined;
    return `taken back ${f}`;
  }
  edit(): string {
    const d = this.#d, f = d.pick(FILES), was = this.said.get(f), n = d.rnd();
    // What git ignores goes soon: while it is there, nothing is from memory.
    if (this.said.has(OLD) && d.rnd() < 0.4) { removeIn(this.root, OLD); this.said.delete(OLD); return `gone ${OLD}`; }
    if (this.#hidden && d.rnd() < 0.4) return this.ignore('old.ts\n');
    if (d.rnd() < 0.015) { this.write(OLD, ['debugger;', ...file(d, OLD)]); return `one that git ignores ${OLD}`; }
    if (d.rnd() < 0.01) return this.ignore('old.ts\nf1.ts\n');
    if (d.rnd() < 0.03) { const g = d.pick(GEN); this.write(g, file(d, g)); return `one in a folder that is left out ${g}`; }
    if (n < 0.04) {
      this.settle(d.pick(['./packages/*', './packages/a/*', './tools/*']), d.pick(['./packages/a/f1.ts', './apps/c1.ts']));
      return 'the tsconfig';
    }
    if (n < 0.07) {
      this.put('packages/b/package.json', `{ "name": "@w/b", "main": "${d.pick(['index.ts', 'b1.api.ts'])}" }`);
      return 'a package.json';
    }
    if (n < 0.1) { this.install(d.rnd() < 0.5); return 'an installed package'; }
    if (n < 0.12) {
      const other = this.#config.replace(/(?<="import\/no-(?:cycle|self-import)": ")error/g, () => d.pick(['off', 'warn']));
      this.put('oxlint.json', d.rnd() < 0.5 ? this.#config : other);
      return 'a rule';
    }
    if (n < 0.14) {
      this.git('checkout', '-qf', 'HEAD', '--', 'packages', 'apps');
      this.#hidden = false;
      for (const [name, said] of this.#first) if (/^(?:packages|apps)/.test(name)) this.said.set(name, said);
      return 'the files of the commit';
    }
    if (was === undefined) { this.write(f, file(d, f)); return `new ${f}`; }
    if (n < 0.2) { removeIn(this.root, f); this.said.delete(f); return `gone ${f}`; }
    if (n < 0.29) { this.write(f, [...was, `// ${String(this.#i++)}`]); return `a comment ${f}`; }
    if (n < 0.33) { this.write(f, was); return `the same bytes ${f}`; }
    if (n < 0.38) {
      // Half written, or put aside: the tool sees none of its imports, and they stand there as before.
      const off = was[0] === '/*' || was.at(-1) === 'const = 1;', all = was.filter((s) => !['/*', '*/', 'const = 1;'].includes(s));
      this.write(f, off ? all : d.pick([['/*', ...all, '*/'], [...all, 'const = 1;']]));
      return `${off ? 'mended' : 'half written'} ${f}`;
    }
    if (n < 0.45) {
      const all = was.map((s) => (s.includes('import type {') ? s.replace('import type {', 'import {') : s.replace('import {', 'import type {')));
      this.write(f, all);
      return `type or not ${f}`;
    }
    if (n < 0.75 && was.length > 0) {
      const at = Math.floor(d.rnd() * was.length);
      this.write(f, d.rnd() < 0.3 ? was.toSpliced(at, 1) : was.toSpliced(at, 1, statement(d, f, this.#i++)));
      return `one statement ${f}`;
    }
    this.write(f, file(d, f));
    return `all of ${f}`;
  }
}

/** A real worktree: imports of its own files come and go, between files that are far from each other. */
function real(d: Dice, root: string, args: Raced['args']): Raced {
  const git = (...a: string[]): string => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (git('status', '--porcelain') !== '') throw new Error(`${root} has changes of its own`);
  const files = git('ls-files', '-z').split('\0').filter((f) => /\.[cm]?[jt]sx?$/.test(f)), touched = new Set<string>();
  const done = (): void => {
    for (const t of touched) if (!files.includes(t) && existsSync(join(root, t))) removeIn(root, t);
    if (touched.size > 0) git('checkout', '-q', 'HEAD', '--', '.');
    touched.clear();
  };
  let n = 0;
  const edit = (): string => {
    if (touched.size > 8) { done(); return 'as in the commit'; }
    const there = files.filter((x) => existsSync(join(root, x))), f = d.pick(there), at = join(root, f), was = readFileSync(at, 'utf8'), to = d.pick(there);
    const way = relative(dirname(f), to), s = way.startsWith('.') ? way : `./${way}`, a = `raced${String(n++)}`;
    const imports = [...was.matchAll(/^import .* from .*$/gm)].map((m) => m[0]), one = imports.length > 0 ? d.pick(imports) : '';
    const more: readonly (readonly [string, string])[] = [
      ['a comment', `${was}\n// ${a}\n`], ['a default import', `import ${a} from '${s}';\n${was}\nvoid ${a}.default;\n`],
      ['a named import', `import { ${a} } from '${s}';\n${was}\nvoid ${a};\n`], ['a side effect', `import '${s}';\n${was}`],
      ['a whole module', `import * as ${a} from '${s}';\n${was}\nvoid ${a}.gone;\n`], ['a re-export', `${was}\nexport * from '${s}';\n`],
      ['a default export', `${was}\nexport default 1;\n`], ['an import less', was.replace(one, '')],
      ['type or not', was.replace(one, one.includes('import type') ? one.replace('import type', 'import') : one.replace('import', 'import type'))],
    ];
    touched.add(f);
    if (d.rnd() < 0.08) { removeIn(root, f); return `gone ${f}`; }
    if (d.rnd() < 0.08) {
      const other = f.replace(/(\.\w+)$/, `-${a}$1`);
      touched.add(other);
      renameSync(join(root, f), join(root, other));
      return `moved ${f}`;
    }
    const [what, text] = d.pick(more);
    writeFileSync(at, text);
    return `${what} ${f} ${what === 'an import less' || what === 'type or not' ? one : to}`;
  };
  return { root, args, edit, done };
}

const show = (x: unknown): string =>
  `${['filename', 'code', 'message'].map((k) => String(field(x, k))).join(' ')} ${JSON.stringify(field(x, 'labels'))}`;
const list = (json: unknown): string[] => { if (!Array.isArray(json)) throw new Error('no list of findings'); return json.map(show).toSorted(); };
let warm: { readonly ask: (cwd: string, args: readonly string[]) => Promise<string>; readonly stop: () => void } | null = null;
function oxlintWorker(node: string, script: string): NonNullable<typeof warm> {
  if (warm) return warm;
  const mod = pathToFileURL(join(dirname(script), '../dist/bindings.js')).href;
  // Write the frame marker via writeSync(1, ...) instead of process.stdout.write: touching process.stdout flips fd 1 to O_NONBLOCK,
  // which causes subsequent native oxlint JSON writes exceeding the OS pipe buffer to truncate mid-string (see oxlint dist/cli.js).
  const code = `import { writeSync } from "node:fs";\nimport { r as lint } from ${JSON.stringify(mod)};\nconst n = () => null, a = async () => null;\n` +
    'process.on("message", async ({ cwd, args }) => {\n' +
    '  try { process.chdir(cwd); await lint(args, a, n, n, a, n, a); } catch {}\n  writeSync(1, "\\0\\n");\n});\n';
  const p = spawn(node, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let buf = '', done: ((s: string) => void) | null = null, turn: Promise<string> = Promise.resolve('');
  p.stdout?.setEncoding('utf8').on('data', (c: string) => {
    buf += c;
    const i = buf.indexOf('\0\n');
    if (i >= 0 && done) { const out = buf.slice(0, i); buf = buf.slice(i + 2); const f = done; done = null; f(out); }
  });
  p.on('exit', () => { done?.(''); done = null; });
  const ask = (cwd: string, args: readonly string[]): Promise<string> => {
    const next = turn.then(() => new Promise<string>((ok) => { done = ok; p.send({ cwd, args }); }));
    turn = next;
    return next;
  };
  warm = { ask, stop: () => { p.kill(); warm = null; } };
  return warm;
}
const stopWarm = (): void => { warm?.stop(); };
async function cold({ root, args: [config, roots, leftOut] }: Raced, [node = '', script = '']: readonly string[]): Promise<string[]> {
  const left = leftOut.split(',').filter(Boolean).flatMap((i) => ['--ignore-pattern', i]);
  const out = await oxlintWorker(node, script).ask(root, ['-c', config, '--format', 'json', ...left, ...roots.split(',')]);
  return list(field(parseJson(out), 'diagnostics'));
}

const small = (d: Dice): Raced => new World(d, readFileSync(join(HERE, '../../lint/oxlint.json'), 'utf8'));
/** `fresh`: the tool was run over everything for this, and that is why. */
interface Said { readonly fresh: string; readonly us: number; readonly judged: number; readonly of: number; readonly got: string[] }
/** The program, and one lane in it. */
function talk(bin: string, tool: string, w: Raced): { readonly ask: () => Promise<Said>; readonly hear: () => void; readonly quit: () => void } {
  const p = spawn(bin, [tool, ...w.args, w.root], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waits: ((line: string) => void)[] = [];
  let have = '';
  p.stdout.setEncoding('utf8').on('data', (text: string) => {
    const lines = (have + text).split('\n');
    have = lines.pop() ?? '';
    for (const line of lines) waits.shift()?.(line);
  });
  p.on('exit', () => { for (const ok of waits) ok('0 0 0 ended'); });
  const ask = async (): Promise<Said> => {
    const line = await new Promise<string>((ok) => { waits.push(ok); p.stdin.write('ask 0\n'); });
    const said = /^0 (\d+) (\d+) (\w+) (?:(?:\w{32}|(\S+)) (\d+) )?(.*)$/.exec(line);
    const got = said?.[3] === 'listed' ? list(parseJson(said[6] ?? '')) : [`${said?.[3] ?? 'nothing'} ${said?.[6] ?? ''}`];
    return { fresh: (said?.[4] ?? '').replaceAll('·', ' '), us: Number(said?.[1]), judged: Number(said?.[2]), of: Number(said?.[5]), got };
  };
  return { ask, hear: () => { p.stdin.write('hear 0\n'); }, quit: () => { p.stdin.end(); } };
}

interface Sum { readonly wrong: string[]; readonly line: string }
/** `quiet`: a mistake is planted, and the first wrong answer is enough. */
async function random(bin: string, tool: string, seed: number, edits: number, quiet = false, make = small): Promise<Sum> {
  const d = throws(seed), w = make(d), wrong: string[] = [];
  const { ask, hear, quit } = talk(bin, tool, w);
  const whole = new Map<string, number>();
  let ring = false, rings = 0, red = 0, us = 0, few = 0, judged = 0;
  const at = (): Promise<string[]> => cold(w, tool.split(','));
  const same = (x: readonly string[], y: readonly string[]): boolean => x.join('\n') === y.join('\n');
  const differs = (what: string, got: readonly string[], want: readonly string[]): void => {
    const more = got.filter((l) => !want.includes(l)), less = want.filter((l) => !got.includes(l));
    wrong.push(`${what}: too much ${more.slice(0, 2).join(' | ')}; missing ${less.slice(0, 2).join(' | ')}`);
    if (!quiet) say(`WRONG ${wrong.at(-1) ?? ''}`);
  };
  try {
    for (let n = 0; n <= edits; n++) {
      if (quiet && wrong.length > 0) break;
      // While a ring stands, all files are judged at each edit, and what is wrong with judging a few does not show. So it mostly goes at once.
      let what = n === 0 ? 'at first' : ring && w.back && d.rnd() < 0.8 ? w.back() : w.edit();
      // As the server does at a save: the lane works ahead of the question.
      if (d.rnd() < 0.4) hear();
      if (d.rnd() < 0.2) {
        const before = await at(), early = ask();
        await wait(d.rnd() * 90);
        const second = w.edit(), one = !/^the files|^an installed/.test(second);
        what += `, ${second} while it works`;
        // What a run over everything says of a tree that changes under it is what the old way says of it too.
        // Nor of a config that is half written: then it says that it cannot tell, and whoever asked runs the old way.
        const { got, fresh } = await early, after = await at(), answered = fresh === '' && !(got[0] ?? '').startsWith('cannot ');
        if (one && answered && !same(got, before) && !same(got, after)) differs(`${String(n)} ${what}, a mix`, got, after);
      }
      const { got, ...spent } = await ask(), want = await at();
      us += spent.us;
      judged += spent.judged;
      if (spent.fresh === '') few++;
      else whole.set(spent.fresh, (whole.get(spent.fresh) ?? 0) + 1);
      ring = want.some((l) => l.includes('no-cycle'));
      rings += want.filter((l) => l.includes('no-cycle')).length;
      red += want.filter((l) => /import\((?!no-cycle)/.test(l)).length;
      if (!same(got, want)) differs(`${String(n)} ${what}`, got, want);
    }
  } finally {
    quit();
    w.done();
  }
  const each = (x: number): string => (x / (edits + 1)).toFixed(1);
  return { wrong, line: `seed ${String(seed)}: ${String(edits)} edits, ${String(wrong.length)} different; at each ${each(judged)} files judged ` +
    `in ${each(us / 1000)} ms, ${each(rings)} rings and ${each(red)} other findings of the import rules; from memory ${String(few)} times; ` +
    `else ${[...whole].map(([why, n]) => `${String(n)} ${why}`).join(', ')}` };
}

/** Each is one thing that nobody tried, put into the small tree, and what is said of it. One of them is a tool of its own. */
const REFUSES: Readonly<Record<string, readonly [RegExp, (w: World, config: string, tool: string) => string | void]>> = {
  'a link to a folder': [/linked is a link/, (w) => { symlinkSync('../tools', join(w.root, 'packages/linked')); }],
  'a link to a file': [/linked\.ts is a link/, (w) => { symlinkSync('../tools/t0.ts', join(w.root, 'packages/linked.ts')); }],
  'a kind of file that has imports too': [/one\.vue is not known/, (w) => { w.put('apps/one.vue', '<script>debugger;</script>'); }],
  'a list of its own of what is left out': [/\.eslintignore is not known/, (w) => { w.put('.eslintignore', 'packages'); }],
  'a config that leaves files out': [/oxlint read \d files, and here are/, (w, config) => {
    w.put('oxlint.json', config.replace('{', '{ "ignorePatterns": ["packages"],'));
  }],
  'a config that goes on elsewhere': [/config has "extends"/, (w, config) => {
    w.put('oxlint.json', config.replace('{', '{ "extends": ["./more.json"],'));
    w.put('more.json', '{}');
  }],
  'a rule that looks at other files': [/rule import\/max-dependencies is not known/, (w, config) => {
    w.put('oxlint.json', config.replace('"import/no-self-import"', '"import/max-dependencies"'));
  }],
  'a rule of another kind that looks at other files': [/rule oxc\/no-barrel-file is not known/, (w, config) => {
    w.put('oxlint.json', config.replace('"import/no-self-import"', '"oxc/no-barrel-file"'));
  }],
  'an oxlint that nobody raced': [/oxlint 9\.9\.9 is not known/, (w, _, tool) => toolIn(w, tool, '9.9.9')],
  'a repo that keeps what others leave out': [/git does not ignore \/\.out/, (w) => { w.put('.gitignore', 'node_modules/\n'); }],
  'a repo in a folder of this one': [/packages\/a\/\.git is not known/, (w) => { w.put('packages/a/.git', 'gitdir: ../../.git\n'); }],
  'a tsconfig with more than one root': [/has rootDirs/, (w) => {
    w.put('tsconfig.json', '{ "compilerOptions": { "rootDirs": ["packages", "apps"] } }');
  }],
  'a tsconfig that begins elsewhere': [/has a baseUrl/, (w) => { w.put('tsconfig.json', '{ "compilerOptions": { "baseUrl": "./packages" } }'); }],
  'a tsconfig that goes on elsewhere': [/goes on in \.\.\/base\.json/, (w) => {
    w.put('packages/tsconfig.json', '{ "extends": "../base.json" }');
    w.put('base.json', '{}');
  }],
  'a tsconfig that goes on in a package': [/goes on in ext/, (w) => { w.put('tsconfig.json', '{ "extends": "ext/tsconfig.json" }'); }],
  'a tsconfig that goes on in a folder that is left out': [/goes on in \.\/gen/, (w) => {
    w.put('tsconfig.json', '{ "extends": "./gen/tsconfig.json" }');
    w.put('gen/tsconfig.json', '{}');
  }],
};
/** None of these is ever answered from memory: the tool is run over everything each time, and for the reason that was meant. */
async function refuses(bin: string, tool: string, quiet = false): Promise<number> {
  const config = readFileSync(join(HERE, '../../lint/oxlint.json'), 'utf8');
  let wrong = 0;
  for (const [i, [name, [reason, put]]] of Object.entries(REFUSES).entries()) {
    if (quiet && wrong > 0) break;
    const w = new World(throws(i), config);
    try {
      const its = put(w, config, tool) ?? tool;
      await wait(60);
      const { ask, quit } = talk(bin, its, w), said = [await ask(), await ask(), await ask()], want = (await cold(w, tool.split(','))).join('\n');
      quit();
      const why = said[2]?.fresh ?? '', ok = said.every((x) => x.fresh !== '' && x.got.join('\n') === want) && reason.test(why);
      if (!ok) wrong++;
      if (!quiet) say(`${ok ? 'ok   ' : 'WRONG'} ${name}: ${why || 'an answer from memory'}`);
    } finally {
      w.done();
    }
  }
  return wrong;
}
/** A tool of its own in the tree, that runs the real one: fixtures/ox-while.mjs. */
function toolIn(w: World, tool: string, version: string): string {
  const [node = '', script = '', library = ''] = tool.split(','), home = 'node_modules/.tool';
  w.put(`${home}/package.json`, JSON.stringify({ type: 'module', version }));
  w.put(`${home}/dist/none.js`, '');
  w.put(`${home}/real`, script);
  w.put(`${home}/bin/oxlint.js`, readFileSync(join(HERE, 'fixtures/ox-while.mjs'), 'utf8'));
  return [node, join(w.root, home, 'bin/oxlint.js'), library].join(',');
}

/** What is written over the tree, `null` for a file that goes; then it is asked. With `during`, that stands there only while the tool reads. */
type Step = Readonly<Record<string, string | null>>;
/**
 * With `heard`, that is written before the second step, and the lane works ahead: nobody asks. What is asked again after the first step
 * is from memory, but for a `far` one: there an import leads to a file that the lane does not look at, or git ignores one.
 */
interface Case { readonly steps: readonly Step[]; readonly during?: Step; readonly heard?: Step; readonly far?: true }
const A = 'packages/a/a.ts', B = 'packages/a/b.ts', C = 'packages/a/c.ts', T = 'tools/t.mjs';
const takes = (what: string, from: string): string => `import ${what} from '${from}';\nuse(x);\n`;
const NO_DEFAULT = 'export const v = 1;\n', DEFAULT = 'export default 1;\n';
/** A file that nobody may open. */
const SHUT = '\0';
const paths = (all: string, odd: string): string => `{ "compilerOptions": { "allowJs": true, "paths": { "~/*": ["${all}"], "odd": ["${odd}"] } } }`;
/** A default that goes, in a file that is taken by this name. */
const goes = (name: string, f: string, more: Step = {}): Case =>
  ({ steps: [{ ...more, [A]: takes('x', name), [f]: DEFAULT }, { [f]: NO_DEFAULT }, { [f]: DEFAULT }] });
/** The same, and the file is one that the walk does not come to. */
const far = (name: string, f: string, more: Step = {}): Case => ({ ...goes(name, f, more), far: true });
/** A name that a module no longer has, for whoever takes all of that module by way of `more`. */
const loses = (name: string, f: string, more: Step): Case => ({ steps: [
  { ...more, [A]: `import * as x from '${name}';\nuse(x.v);\n`, [f]: NO_DEFAULT }, { [f]: 'export const w = 1;\n' }, { [f]: NO_DEFAULT }] });
/** A ring that closes by this statement, and opens. */
const closes = (by: string): Case => ({ steps: [
  { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT, [B]: NO_DEFAULT }, { [B]: by + NO_DEFAULT }, { [B]: NO_DEFAULT }] });
/** A module that is given on as one name, by these words. */
const given = (words: string): Case => ({ steps: [
  { [A]: "import { ns } from './b.ts';\nuse(ns.v);\n", [B]: `import * as ns from './c.ts';\n${words}\n`, [C]: NO_DEFAULT }, { [C]: DEFAULT },
  { [C]: NO_DEFAULT }] });
/** A folder beside the tree, as when a worktree has the installed packages of another one. */
const AWAY = { '$AWAY/package.json': '{ "name": "away", "main": "i.ts" }', 'node_modules/other': '-> $AWAY' };
const BAR = { 'packages/bar/package.json': '{ "name": "bar", "main": "index.ts" }', 'node_modules/other': '-> ../packages/bar' };
/**
 * The random tree holds a ring most of the time, and then everything is judged at each edit: what is wrong with judging a few files does not show.
 * These begin without one. Each step has to change what a cold run finds, or the case shows nothing.
 */
const CASES: Readonly<Record<string, Case>> = {
  'a type that becomes a value closes a ring': { steps: [
    { [A]: takes('type { v as x }', './b.ts') + NO_DEFAULT, [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT },
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT }, { [A]: takes('type { v as x }', './b.ts') + NO_DEFAULT }] },
  'a file that does not parse is mended': { steps: [
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT, [B]: `${takes('{ v as x }', './a.ts')}const = 1;\n${NO_DEFAULT}` },
    { [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT }, { [B]: `${takes('{ v as x }', './a.ts')}const = 1;\n${NO_DEFAULT}` }] },
  'a file that does not parse is mended, and nobody judges it': { steps: [
    { [A]: takes('{ v as x }', '../../tools/t.mjs') + NO_DEFAULT, [T]: `${takes('{ v as x }', '../packages/a/a.ts')}const = 1;\n${NO_DEFAULT}` },
    { [T]: takes('{ v as x }', '../packages/a/a.ts') + NO_DEFAULT }, { [T]: `${takes('{ v as x }', '../packages/a/a.ts')}const = 1;\n${NO_DEFAULT}` }] },
  'an import that stood in a comment': { steps: [
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT, [B]: `/*\n${takes('{ v as x }', './a.ts')}*/\n${NO_DEFAULT}` },
    { [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT }, { [B]: `/*\n${takes('{ v as x }', './a.ts')}*/\n${NO_DEFAULT}` }] },
  'a ring of three closes and opens': { steps: [
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT, [B]: takes('{ v as x }', './c.ts') + NO_DEFAULT, [C]: NO_DEFAULT },
    { [C]: takes('{ v as x }', './a.ts') + NO_DEFAULT }, { [C]: NO_DEFAULT }] },
  'a ring that its own file does not tell of': { steps: [
    { [A]: NO_DEFAULT, [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT },
    { [A]: `// ${OFF} import/no-cycle\n${takes('{ v as x }', './b.ts')}${NO_DEFAULT}` }, { [A]: NO_DEFAULT }] },
  'a comment for a ring that is no more': { steps: [
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT, [B]: `// ${OFF} import/no-cycle\n${takes('{ v as x }', './a.ts')}${NO_DEFAULT}` },
    { [A]: NO_DEFAULT }, { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT }] },
  'a file that git ignored': { far: true, steps: [
    { '.gitignore': `${LEAVES}packages/made/\n`, 'packages/made/m.ts': 'debugger;\n', [A]: DEFAULT }, { [A]: 'debugger;\n' }, { '.gitignore': LEAVES }] },
  'a file that git ignores later, by a list in its folder': { steps: [
    { [A]: DEFAULT, [C]: 'debugger;\n' }, { [IGNORES]: 'c.ts\n' }, { [IGNORES]: 'none\n' }] },
  'a file that git ignores later, by a list that is no file of the tree': { steps: [
    { [A]: DEFAULT, [C]: 'debugger;\n' }, { '.git/info/exclude': 'c.ts\n' }, { '.git/info/exclude': 'none\n' }] },
  'a new file that git ignores': { steps: [
    { [A]: DEFAULT, [IGNORES]: 'c.ts\n' }, { [A]: 'debugger;\n', [C]: 'debugger;\n' }, { [IGNORES]: 'none\n' }] },
  'a new file that the tool leaves out by its name': { steps: [{ [A]: DEFAULT }, { [A]: 'debugger;\n', 'packages/a/x-min.js': 'debugger;\n' }] },
  'a file without an ending that stands before another': { steps: [
    { [A]: takes('x', './b'), [B]: NO_DEFAULT }, { 'packages/a/b': 'text' }, { 'packages/a/b': null }] },
  'a name that goes, two files into a folder that is left out': {
    ...loses('../../gen/index', 'gen/api.ts', { 'gen/index.ts': "export * from './api';\n" }), far: true },
  'a name that goes, two files into a folder that every repo leaves out': {
    ...loses('../../.out/index', '.out/api.ts', { '.out/index.ts': "export * from './api';\n" }), far: true },
  'a ring through a folder that is left out': { far: true, steps: [
    { [A]: takes('{ v as x }', '../../gen/one') + NO_DEFAULT, 'gen/one.ts': "export { v } from './two';\n", 'gen/two.ts': NO_DEFAULT },
    { 'gen/two.ts': `import '../packages/a/a.ts';\n${NO_DEFAULT}` }, { 'gen/two.ts': NO_DEFAULT }] },
  'a default that goes from a folder that is left out, by another ending': far('../../gen/x.mjs', 'gen/x.mts'),
  'a default that goes from a folder that is left out, by its own name': far('../../gen', 'gen/index.ts'),
  'a default that goes from a folder that is left out, by an alias':
    far('~/x', 'gen/x.ts', { 'tsconfig.json': paths('./gen/*', './nowhere.ts') }),
  'a default that goes from a folder that is left out, by a name of its package.json':
    far('#x', 'gen/x.ts', { 'package.json': '{ "name": "world", "imports": { "#x": "./gen/x.ts" } }' }),
  'a default that goes from a folder that is left out, by an alias for a package that leads there': far('q', 'gen/x.ts', {
    'package.json': '{ "name": "world", "main": "gen/x.ts" }', 'tsconfig.json': paths('./nowhere/*', '.').replace('"odd"', '"q"') }),
  'a folder that is left out and comes later': { steps: [
    { [A]: takes('x', '../../late/x') }, { '.gitignore': `${LEAVES}late/\n`, 'late/x.ts': NO_DEFAULT }, { 'late/x.ts': DEFAULT }] },
  'a default that goes, by a path from the top of the disk': far('$ROOT/packages/a/b.ts', B),
  // The one above is found by the last part of its name too. This one lies where the walk does not come to: only its whole path tells.
  'a default that goes from a folder that is left out, by a path from the top of the disk': far('$ROOT/gen/x.ts', 'gen/x.ts'),
  'a default that goes from a package that is linked by another name': goes('other', 'packages/bar/index.ts', BAR),
  'a default that goes from a package that is linked and not in the tree': far('other', '.out/bar/index.js', {
    '.out/bar/package.json': '{ "name": "bar", "main": "index.js" }', 'node_modules/other': '-> ../.out/bar' }),
  'a name that goes from a package that is linked into another tree': {
    ...loses('other', '$AWAY/i.ts', AWAY), far: true },
  'the same, by way of a file that nobody judges': { far: true, ...loses('../../tools/t.mjs', '$AWAY/i.ts', {
    ...AWAY, [T]: "export * from 'other';\n" }) },
  'the same, by way of an installed package': { far: true, ...loses('one', '$AWAY/i.ts', { ...AWAY,
    'node_modules/one/package.json': '{ "name": "one", "main": "i.js", "dependencies": { "other": "*" } }',
    'node_modules/one/i.js': "export * from 'other';\n" }) },
  'a package that is linked into another tree, and nobody who is judged sees it': loses('../../tools/t.mjs', T, { ...AWAY,
    'tools/t1.js': "export * from 'other';\n" }),
  'a ring through a folder that is left out, by way of a file that nobody judges': { far: true, steps: [
    { [A]: takes('{ v as x }', '../../tools/t.mjs') + NO_DEFAULT, [T]: `import '../gen/two';\n${NO_DEFAULT}`, 'gen/two.ts': NO_DEFAULT },
    { 'gen/two.ts': `import '../packages/a/a.ts';\n${NO_DEFAULT}` }, { 'gen/two.ts': NO_DEFAULT }] },
  'a name that goes from a linked package, by way of an installed one': loses('one', 'packages/bar/index.ts', { ...BAR,
    'node_modules/one/package.json': '{ "name": "one", "main": "i.js" }', 'node_modules/one/i.js': "export * from 'other';\n" }),
  'a default that goes, by an alias that ends in a slash':
    goes('~/a/sub/', 'packages/a/sub/index.ts', { 'tsconfig.json': paths('./packages/*', './nowhere.ts') }),
  'a ring by a statement with a blank that Rust does not count': closes("import\uFEFF'./a.ts';\n"),
  'a ring by a statement with a blank that JavaScript does not count': closes("import\u200B'./a.ts';\n"),
  'a ring by a statement with a blank that is no word': closes("export *\u00A0from\u00A0'./a.ts';\n"),
  'a module that is given on, with the end of the list in a comment': given('export { /* } */ ns };'),
  'a module that is given on, with other blanks': given('export {\u00A0ns\u00A0};'),
  'a ring through a script that no project has': { steps: [
    { [A]: takes('{ v as x }', '../../tools/t.mjs') + NO_DEFAULT, [T]: NO_DEFAULT },
    { [T]: takes('{ v as x }', '../packages/a/a.ts') + NO_DEFAULT }, { [T]: NO_DEFAULT }] },
  'a file that is gone, and another that stands in for it': { steps: [
    { [A]: takes('{ v as x }', './b') + NO_DEFAULT, [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT, 'packages/a/b.js': NO_DEFAULT },
    { 'packages/a/b.js': null }, { 'packages/a/b.js': NO_DEFAULT }] },
  'a name that goes, by way of a file in between': { steps: [
    { [A]: 'import * as x from \'./b.ts\';\nuse(x.v);\n', [B]: 'export * from \'./c.ts\';\n', [C]: NO_DEFAULT }, { [C]: DEFAULT }, { [C]: NO_DEFAULT }] },
  'a name that goes from a module that is taken as one name': { steps: [
    { [A]: 'import { ns } from \'./b.ts\';\nuse(ns.v);\n', [B]: 'import * as ns from \'./c.ts\';\nexport { ns };\n', [C]: NO_DEFAULT },
    { [C]: DEFAULT }, { [C]: NO_DEFAULT }] },
  'a module that is no longer given on': { steps: [
    { [A]: 'import { ns } from \'./b.ts\';\nuse(ns.v);\n', [B]: 'export * as ns from \'./c.ts\';\n', [C]: DEFAULT },
    { [B]: 'export const ns = { v: 1 };\n' }, { [B]: 'export * as ns from \'./c.ts\';\n' }] },
  'a default that goes': goes('./b.ts', B),
  'a default that goes, by another ending': goes('./b.js', B),
  'a default that goes from a script': goes('../../tools/t.mjs', T),
  'a default that goes, by an alias': goes('~/a/b.ts', B, { 'tsconfig.json': paths('./packages/*', './nowhere.ts') }),
  'a default that goes, by a name of the tsconfig': goes('odd', B, { 'tsconfig.json': paths('./nowhere/*', './packages/a/b.ts') }),
  'a default that goes, by a name that stands after a comment on names':
    goes('odd', B, { 'tsconfig.json': `// "paths": {}\n${paths('./nowhere/*', './packages/a/b.ts')}` }),
  'a default that goes from a package': goes('@w/b', 'packages/b/main.api.ts', {
    'packages/b/package.json': '{ "name": "@w/b", "main": "main.api.ts" }',
  }),
  'a default that goes from the index of a folder': goes('./sub', 'packages/a/sub/index.ts'),
  'an alias that leads elsewhere': { steps: [
    { [A]: takes('x', '~/b.ts'), 'packages/b.ts': DEFAULT, 'apps/b.ts': NO_DEFAULT, 'tsconfig.json': paths('./packages/*', './nowhere.ts') },
    { 'tsconfig.json': paths('./apps/*', './nowhere.ts') }, { 'tsconfig.json': paths('./packages/*', './nowhere.ts') }] },
  'an installed package is another': { steps: [{ [A]: takes('x', 'ext') }, { 'node_modules/ext': 'less' }, { 'node_modules/ext': 'whole' }] },
  'an installed package is another, and all of them are behind a link': {
    steps: [{ [A]: takes('x', 'ext'), node_modules: 'link' }, { 'node_modules/ext': 'less' }, { 'node_modules/ext': 'whole' }] },
  // Its folder stays where it is, so the folder of all packages tells nothing: only its own package.json does.
  'an installed package is written anew in its place': { steps: [
    { [A]: takes('x', 'ext'), 'node_modules/ext/less.js': NO_DEFAULT }, { 'node_modules/ext/package.json': '{ "name": "ext", "main": "less.js" }' },
    { 'node_modules/ext/package.json': '{ "name": "ext", "main": "i.js" }' }] },
  'a look that breaks off at a file that cannot be read': {
    steps: [{ [A]: takes('x', './b.ts'), [B]: DEFAULT, [C]: DEFAULT }, { [C]: DEFAULT }, { [B]: DEFAULT }], heard: { [B]: NO_DEFAULT, [C]: SHUT } },
  'what is left out has a fault': { steps: [{ [A]: DEFAULT, 'apps/off/o.ts': 'debugger;\n' }, { [A]: 'debugger;\n' }] },
  // The tool skips a new one by itself. One that is there from the start shows in how many files it read.
  'what the tool leaves out by its name has a fault': { steps: [
    { [A]: DEFAULT, 'packages/a/x-min.js': 'debugger;\n', 'packages/a/x_min.js': 'debugger;\n' }, { [A]: 'debugger;\n' }] },
  'a tsconfig is another while the tool reads': { during: { 'tsconfig.json': paths('./apps/*', './nowhere.ts') }, steps: [
    { [A]: takes('x', '~/b.ts'), 'packages/b.ts': DEFAULT, 'apps/b.ts': NO_DEFAULT, 'tsconfig.json': paths('./packages/*', './nowhere.ts') },
    { [A]: `${takes('x', '~/b.ts')}debugger;\n` }] },
  // Another one is gone meanwhile, so that the number of files says nothing.
  'a file is there only while the tool reads': { during: { 'packages/a/b.js': NO_DEFAULT, [C]: null }, steps: [
    { [A]: takes('x', './b'), [B]: DEFAULT, [C]: DEFAULT }, { [A]: `${takes('x', './b')}debugger;\n` }] },
};
/** What went wrong in one case. With `read`, the lane has read every file before the first edit; without, only the tool did. */
async function tryOne({ steps, during, heard, far: may }: Case, read: boolean, bin: string, tool: string, config: string): Promise<string[]> {
  const [node = '', script = ''] = tool.split(',');
  const w = new World(throws(1), config, []), away = throwaway('lint-race-'), wrong: string[] = [];
  const put = (all: Step): void => {
    for (const [name, words] of Object.entries(all)) {
      const f = name.replace('$AWAY', relative(w.root, away)), text = words?.replace('$ROOT', w.root).replace('$AWAY', away) ?? null;
      if (f === 'node_modules/ext') w.install(text === 'whole');
      else if (f === 'node_modules') {
        // As in a worktree that has another one's packages: what they are is told by the name of their folder.
        mkdirSync(join(w.root, '.out/kept'), { recursive: true });
        renameSync(join(w.root, f), join(w.root, '.out/kept', f));
        symlinkSync('.out/kept/node_modules', join(w.root, f));
      }
      else if (text === SHUT) chmodSync(join(w.root, f), 0o200);
      else if (text?.startsWith('-> ')) symlinkSync(text.slice(3), join(w.root, f));
      else if (typeof text === 'string') { if (existsSync(join(w.root, f))) chmodSync(join(w.root, f), 0o644); w.put(f, text); }
      else removeIn(w.root, f);
    }
  };
  const version = field(parseJson(readFileSync(join(dirname(script), '../package.json'), 'utf8')), 'version');
  const own = toolIn(w, tool, String(version)), plan = join(w.root, 'node_modules/.tool/during.json');
  const lane = talk(bin, during ? own : tool, w);
  let last = 'nothing yet';
  try {
    for (const [i, step] of steps.entries()) {
      if (heard && i === 1) {
        put(heard);
        await wait(80);
        lane.hear();
        await wait(400);
      }
      put(step);
      if (read) lane.hear();
      const disturbed = during && (i > 0 || !read);
      if (disturbed) writeFileSync(plan, JSON.stringify(during));
      // What was written a moment ago is not kept, and the next step would have all judged.
      if (i === 0) await wait(60);
      let said = await lane.ask();
      // A run over everything says what it read, as the old way does. What is kept of it has to be right.
      if (disturbed && said.fresh !== '') said = await lane.ask();
      if (read && i === 0) {
        said = await lane.ask();
        if (!may && said.fresh !== '') wrong.push(`step 0: asked again, all was judged again: ${said.fresh}`);
      }
      const { got } = said, want = (await cold(w, [node, script])).join('\n');
      if (want === last) wrong.push(`step ${String(i)}: a cold run finds the same as before, so this shows nothing`);
      if (want !== got.join('\n')) wrong.push(`step ${String(i)}: it said ${got.join(' | ').slice(0, 160)}; cold: ${want.slice(0, 160)}`);
      if (during && existsSync(plan)) wrong.push(`step ${String(i)}: the tool was not asked`);
      last = want;
    }
  } finally {
    lane.quit();
    w.done();
    clear(away);
  }
  return wrong;
}
/** Every case, or a share of them, five at a time, and what went wrong, in the order of the list. */
async function cases(bin: string, tool: string, share = '0/1', quiet = false): Promise<readonly [tried: number, wrong: string[]]> {
  const [mine = 0, of = 1] = share.split('/').map(Number);
  const config = readFileSync(join(HERE, '../../lint/oxlint.json'), 'utf8');
  const some = Object.entries(CASES).filter((_, i) => i % of === mine);
  const all = some.flatMap(([name, it]) => [{ name, it, read: true }, { name: `${name}, not read yet`, it, read: false }]);
  let found = false;
  const wrong = await mapBounded(all, 5, async ({ name, it, read }) => {
    // With a mistake planted, the first wrong answer is enough.
    if (quiet && found) return [];
    const said = (await tryOne(it, read, bin, tool, config)).map((x) => `${name}, ${x}`);
    found ||= said.length > 0;
    if (!quiet) say(said.length === 0 ? `ok    ${name}` : said.map((x) => `WRONG ${x}`).join('\n'));
    return said;
  });
  return [some.length, wrong.flat()];
}

/** A name, then what is replaced by what, in lint_ox.rs or the file that comes last. */
const PLANTS: readonly (readonly string[])[] = [
  ['an edit opens no ring', '= edited.iter().map(String::as_str).collect()', '= Vec::new()'],
  ['a file that did not parse opens no ring',
    '= edited.iter().map(String::as_str).collect()', '= edited.iter().filter(|f| !self.found.contains_key(*f)).map(String::as_str).collect()'],
  ['a file that is no TypeScript is left out', "end.strip_prefix(['m', 'c']).unwrap_or(end)", 'end'],
  ['a file in between that gives it on is not followed', 'if e.gives {\n                    todo', 'if false {\n                    todo'],
  ['a ring that opens is forgotten', '.filter(|(_, l)| l.iter().any(|l| is_ring(l)))', '.filter(|_| false)'],
  ['a ring that closes is told of one file', 'ix.on_a_ring(&turned, homes).into_iter()', 'ix.on_a_ring(&turned, homes).into_iter().take(0)'],
  ['a comment for a ring that is no more is not seen', 'is_some_and(|t| t.hides)', 'is_some_and(|_| false)'],
  ['a file outside the folders is not read', 'else if is_code(name) {', 'else if is_code(name) && self.setup.roots.iter().any(|r| f.starts_with(r)) {'],
  ['who imports a file that is gone is not asked again', 'for f in new.iter().chain(gone) {\n            turned', 'for f in new {\n            turned'],
  ['who takes a default is not asked again', 'if e.whole || e.gives || space {', 'if e.gives || space {'],
  ['who takes a module by its name is not asked again', 'if e.whole || e.gives || space {', 'if e.whole || e.gives {'],
  ['one that stops to give on a module is forgotten', 'before.contains(f) || ', ''],
  ['one that nobody read before it changed said nothing', 'unread.contains(f) || ', ''],
  ['a setting changes nothing', 'self.all |= old.is_none_or(|c| c.key != new.key);', 'self.all |= old.is_none();'],
  ['an installed package changes nothing', 'if !same(&self.outside) {', 'if false {'],
  ['a package that changed before its import was read', '!is_old(&self.outside, at)', 'false && !is_old(&self.outside, at)'],
  ['a comment is read as a setting', 'let json = plain(json);', 'let json = json.to_string();'],
  ['names by an alias are not followed', 'ix.lasts.entry(',
    'if e.to.starts_with(\'~\') { continue }\n                    ix.lasts.entry('],
  ['a name that a tsconfig gives is not followed', 'for (_, path) in homes.given.iter()', 'for (_, path) in homes.given.iter().take(0)'],
  ['a package of the tree is not followed', 'out.extend(names.iter()', 'out.extend(names.iter().take(0)'],
  ['an index is not found by its folder', 'if last(&at) == "index" {', 'if false {'],
  ['the ending has to be right', 'let name = name.split([\'.\', \'?\', \'#\']).next().unwrap_or_default();', ''],
  ['no last look after the tool', 'if !self.still() {', 'if false {'],
  ['a file written while everything was read counts as read',
    'match s.filter(|s| is_sure(*s, at)) {\n                Some(stamp) => Seen', 'match s {\n                Some(stamp) => Seen'],
  ['a setting written while everything was read counts as read', 'if !context || !dirs {', 'if !dirs {'],
  ['a file that came and went while everything was read', 'if !context || !dirs {', 'if !context {'],
  ['what git ignores is judged too', 'if mine != read {', 'if false {'],
  ['a new file that git ignores is judged', 'self.ignores(&change.new)?;', ''],
  ['a list in a folder of what git ignores is not read', '| ".gitignore" ', ''],
  ['the list of git itself is not read', 'paths.push(self.exclude.clone());', ''],
  ['a name that the tool leaves out is judged', '[".min.", "-min.", "_min."]', '[".min."]'],
  ['a file without an ending is nothing', '.filter(|f| is_endless(f))', '.filter(|_| false)'],
  ['a folder that is left out is known', 'Err(why) => far.push((f.as_str(), e, why)),', 'Err(_) => {}'],
  ['a folder that is left out, by its own name, is known', '.chain([path.len()])', ''],
  ['an alias into a folder that is left out is known', 'paths.extend(self.paths(raw));', ''],
  ['what a file gives on from another tree is known', 'e.gives || far == Far::Back', 'far == Far::Back'],
  ['an installed package uses nothing of another tree', 'if away.is_empty() {', 'if true {'],
  ['a file that nobody judges leads nowhere', 'if self.is_asked(f) || ix.behind(', 'if self.is_asked(f) || false && ix.behind('],
  ['a name of a package.json leads nowhere', '.filter(|h| all || ', '.filter(|h| '],
  ['a path from the top of the disk leads nowhere', "if raw.starts_with('/') &&", 'if false &&'],
  ['a link has no name of its own', 'names: vec![name]', 'names: vec![]'],
  ['a link that leads out of the tree is known', '.map_or(Some(Far::Away), |dir|', '.map_or(None, |dir|'],
  ['an installed package gives nothing on', 'out.extend(&self.installed);', ''],
  ['a slash at the end is part of the name', 'matches!(p, "" | "." | "..")', 'matches!(p, "." | "..")'],
  ['the blanks of Rust are all there are', " || matches!(c, '\\u{feff}' | '\\u{200b}')", ''],
  ['a blank is a word when it is no ASCII', '!c.is_ascii() && !is_blank(c)', '!c.is_ascii()'],
  ['the end of a list in a comment is the end', 'end = skip(text, end + c.len_utf8());', 'end += c.len_utf8();'],
  ['only the rules of import/ look at other files', 'name == FAR || ', ''],
  ['each oxlint is known', 'if !RACED.contains(&version) {', 'if false {'],
  ['a repo in a folder is nothing', '".eslintignore" | ".git")', '".eslintignore")'],
  ['a tsconfig in a folder that is left out counts as read', ' && !self.is_left(&under(parent(file), &other))', ''],
  ['a look that breaks off is forgotten', 'self.all = true;\n                    self.strange = Some(why)', 'self.strange = Some(why)'],
  ['a config that is not known here is', 'return Err(why.clone());', ''],
  ['what is left out is judged', '!is_small(last(file)) && !left_out', '!is_small(last(file))'],
  ['a linked node_modules is never known', 'if r.is_empty() && *s == "node_modules" &&', 'if false && r.is_empty() && *s == "node_modules" &&', 'lint.rs'],
];
async function plants(work: string, tool: string, share: string, edits: number): Promise<number> {
  const [mine = 0, of = 1] = share.split('/').map(Number), crate = join(work, 'race/lint'), source = join(work, 'crate/src');
  mkdirSync(source, { recursive: true });
  cpSync(join(HERE, 'lint'), crate, { recursive: true });
  cpSync(join(HERE, '../crate/src'), source, { recursive: true });
  const read = (place: string): string => readFileSync(join(HERE, '../crate/src', place), 'utf8');
  const bare = read('lint_ox.rs');
  const texts = [{ name: 'nothing planted', place: 'lint_ox.rs', was: bare, text: bare }, ...PLANTS.map(([name = '', from = '', to, place = 'lint_ox.rs']) => {
    const was = read(place), n = from === '' ? 0 : was.split(from).length - 1;
    if (to === undefined || n !== 1) throw new Error(`cannot plant "${name}": its words are there ${String(n)} times`);
    return { name, place, was, text: was.replace(from, () => to) };
  })];
  let lived = 0;
  for (const [i, { name, place, was, text }] of texts.entries()) {
    if (i % of !== mine) continue;
    writeFileSync(join(source, place), text);
    const b = spawnSync('cargo', ['build', '--release', '--locked', '--quiet'], { cwd: crate, encoding: 'utf8' });
    writeFileSync(join(source, place), was);
    if (b.status !== 0) throw new Error(`"${name}" does not build:\n${b.stderr}`);
    const bin = join(crate, 'target/release/lint-race'), odd = await refuses(bin, tool, true);
    const shown = [...(await cases(bin, tool, '0/1', true))[1], ...odd > 0 ? [`${String(odd)} trees that it does not know, from memory`] : []];
    const wrong = shown.length > 0 ? shown : (await random(bin, tool, 7, edits, true)).wrong, good = wrong.length > 0 === (i > 0);
    if (!good) lived++;
    say(`${good ? 'ok   ' : 'LIVED'} ${name}: ${(wrong[0] ?? 'every answer is right').slice(0, 220)}`);
  }
  return lived;
}

/**
 * A resident program from before there was a lane for oxlint. It knows the two words that every build has known, and ends for another build that
 * asks with one of them. It cannot answer anything else, and it stays: asked with a new word, the memory would never be used again.
 */
async function older(home: string): Promise<{ readonly asked: readonly string[]; readonly close: () => void }> {
  const asked: string[] = [], sock = join(home, 'sock');
  const server = createServer({ allowHalfOpen: true }, (s) => {
    let question = '';
    s.setEncoding('utf8').on('data', (d: string) => { question += d; }).on('end', () => {
      const [word = ''] = question.split('\n'), known = word === 'check' || word === 'lint', text = known ? '' : 'it does not know this question';
      asked.push(word);
      if (known) server.close();
      s.end(`${text}\n${known ? '76' : '75'} ${String(text.length)}\n`);
    });
  });
  server.listen(sock);
  await once(server, 'listening');
  return { asked, close: () => { server.close(); } };
}

/**
 * The whole program, as an agent meets it: two trees with the same paths and other bytes, edited at random, each with a lane of its own, and types
 * asked beside them. In every third round all of it is asked four times at once; in one of those the program is killed meanwhile.
 */
async function door(program: string, tool: string, seed: number, edits: number): Promise<number> {
  const trees = [small(throws(seed)), small(throws(seed + 1))] as const, home = throwaway('live-'), env = { LIVE_HOME: home, LIVE_MIN_FREE: '0' };
  const [node = '', script = '', library = ''] = tool.split(','), dies = Math.ceil(edits / 6) * 3;
  let wrong = 0, few = 0, all = 0;
  const tell = (line: string): void => { wrong++; say(`WRONG ${line}`); };
  const types = async (w: Raced): Promise<string | null> => {
    const r = await run(program, ['check'], w.root, env);
    // Where the errors are, in TypeScript. This race found two faults of the types after an edit that are not mended yet: errors in a plain
    // script that nobody asked to check, and old words for a name that is missing. Here it only has to work beside the other.
    const at = errorsIn(r.out).flatMap((l) => /^[^(]*\.tsx?\(\d+,\d+\): error/.exec(l) ?? []);
    return r.code === 0 || r.code === 2 ? at.toSorted().join('\n') : null;
  };
  const lint = async (w: Raced): Promise<string | null> => {
    const [config, roots, leftOut] = w.args, left = leftOut.split(',').flatMap((i) => ['--ignore-pattern', i]);
    const args = ['oxlint', '--node', node, '--script', script, '--library', library, '--config', config, ...left, ...roots.split(',')];
    const r = await run(program, args, w.root, env);
    const [line = '', ...rest] = r.out.split('\n').filter(Boolean);
    if (r.code !== 0 || !/^\d+ files, (?:state [0-9a-f]{32}|read just now: .+)$/.test(line)) return null;
    all++;
    if (line.includes(', state ')) few++;
    return rest.map((l) => show(parseJson(l))).toSorted().join('\n');
  };
  try {
    for (let n = 0; n <= edits; n++) {
      const whats = trees.map((w) => (n === 0 ? 'at first' : w.edit()));
      // It hears of a save by itself, when there is time.
      if (n % 2 === 0) await wait(150);
      const many = n % 3 === 0, asks = trees.flatMap((w, i) => Array.from({ length: many ? 4 : 1 }, () => [{ w, i, ask: lint }, { w, i, ask: types }]).flat());
      const open = mapBounded(asks, asks.length, async ({ w, i, ask }) => ({ i, ask, got: await ask(w) }));
      if (n > 0 && n === dies) {
        await wait(20);
        const pids = await residentsOf(`${program} serve`);
        if (pids.length !== 1) tell(`${String(n)}: ${String(pids.length)} programs that stay, not one`);
        for (const pid of pids) end(pid);
      }
      const got = await open;
      for (const [i, w] of trees.entries()) {
        const want = { lint: (await cold(w, tool.split(','))).join('\n'), types: await types(w) };
        for (const g of got.filter((x) => x.i === i)) {
          // Whoever asked the one that was killed may get no answer, and then the old way runs. Never another answer.
          if (g.got === null && n === dies) continue;
          const kind = g.ask === lint ? 'lint' : 'types', said = [g.got, want[kind]].map((x) => String(x).slice(0, 200)).join('; alone: ');
          if (g.got !== want[kind]) tell(`${String(n)} ${whats[i] ?? ''}, tree ${String(i + 1)}, ${kind}: it said ${said}`);
        }
      }
    }
    // Another build is there already, as when one worktree has an older pin: it makes room.
    const [w] = trees, other = join(home, 'other');
    await run(program, ['stop'], home, env);
    cpSync(program, other);
    await run(other, ['check'], w.root, env);
    const pids = [(await residentsOf(`${other} serve`)).length], got = await lint(w), want = (await cold(w, tool.split(','))).join('\n');
    pids.push((await residentsOf(`${other} serve`)).length, (await residentsOf(`${program} serve`)).length);
    if (got !== want || pids.join(' ') !== '1 0 1') tell(`another build is there: programs ${pids.join(' ')}, it said ${String(got).slice(0, 200)}`);
    await run(program, ['stop'], home, env);
    const old = await older(home), got2 = await lint(w), again = await lint(w), want2 = (await cold(w, tool.split(','))).join('\n');
    old.close();
    if (old.asked.length !== 1 || got2 !== want2 || again !== want2) {
      tell(`an older build is there, asked ${old.asked.join(' ')}: ${String(got2).slice(0, 200)}`);
    }
    if (few * 2 < all) tell(`only ${String(few)} of ${String(all)} from memory`);
  } finally {
    await run(program, ['stop'], home, env);
    for (const w of trees) w.done();
    clear(home);
  }
  say(`${String(edits)} edits in each of two trees, ${String(all)} answers, ${String(few)} from memory, ${String(wrong)} wrong`);
  return wrong;
}

const [verb = '', program = '', tool = '', a = '', b = '', tree = '', config = '', roots = '', leftOut = ''] = process.argv.slice(2);
try {
  if (verb === 'random' || verb === 'tree') {
    const r = await random(program, tool, Number(a), Number(b), false, verb === 'tree' ? (d) => real(d, tree, [config, roots, leftOut]) : small);
    say(r.line);
    process.exitCode = r.wrong.length > 0 ? 1 : 0;
  } else if (verb === 'cases') {
    const [tried, wrong] = await cases(program, tool, a || '0/1');
    say(`${String(tried)} cases, each twice, ${String(wrong.length)} wrong`);
    process.exitCode = wrong.length > 0 ? 1 : 0;
  } else if (verb === 'refuses') {
    process.exitCode = await refuses(program, tool) > 0 ? 1 : 0;
  } else if (verb === 'door') {
    process.exitCode = await door(program, tool, Number(a), Number(b)) > 0 ? 1 : 0;
  } else if (verb === 'plants') {
    const lived = await plants(program, tool, a, Number(b));
    say(`share ${a} of ${String(PLANTS.length)} mistakes planted, ${String(lived)} not caught`);
    process.exitCode = lived > 0 ? 1 : 0;
  } else {
    process.stderr.write('use: ox.ts random|tree|cases|refuses|door|plants ...\n');
    process.exitCode = 64;
  }
} finally {
  stopWarm();
}
