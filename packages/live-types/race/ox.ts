// lint_ox.rs against oxlint run cold over the same folders: the way a check runs it today.
//   node ox.ts random <program> <node,script,library> <seed> <edits>   random edits of a small tree full of imports; exit 1 when an answer differed
//   node ox.ts tree <program> <node,script,library> <seed> <edits> <worktree> <config> <folder,...> <pattern,...>   the same in a real
//                                                                      worktree that is there to be written in; it is put back at the end
//   node ox.ts refuses <program> <node,script,library>   trees and configs that it does not know: it has to say so, and never what it finds
//   node ox.ts cases <program> <node,script,library>   small trees, each edited so that one mistake would show
//   node ox.ts plants <build folder> <node,script,library> <share, as 0/4> <edits>   each mistake planted in lint_ox.rs has to give a wrong answer
// The tree is small so that nearly every edit reaches another file: a ring opens or closes, a name stops or starts to be exported, a file
// takes another's place, a setting or an installed package changes. Two in ten edits are made while the lane is still at work: what it says
// then has to be right for the tree before or after that edit, never for a mix of both.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { field, parseJson } from '../../contract/contract.api.ts';
import { dice } from './kinds.ts';
import { run } from './race.api.ts';
import { clear, removeIn, throwaway } from './throwaway.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url)), ROOTS = 'packages,apps', LEFT_OUT = '**/left/**,apps/off';
/** `sub.ts` and `sub/index.ts`, `f0.ts` and `f0.js` stand for each other. `tools` is judged by nobody, and rings go through it. */
const FILES = ['packages/a/f0.ts', 'packages/a/f0.js', 'packages/a/f1.ts', 'packages/a/F2.tsx', 'packages/a/sub/index.ts', 'packages/a/sub.ts',
  'packages/a/left/l0.ts', 'packages/b/index.ts', 'packages/b/b1.api.ts', 'apps/c0.mjs', 'apps/c1.ts', 'apps/off/o.ts', 'apps/s.min.js',
  'tools/t0.ts', 'tools/t1.js'];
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
  if (rnd() < 0.12) return pick(['ext', 'ext', './nowhere.ts', 'odd', '@w/b', 'node:fs']);
  const way = relative(dirname(from), to), path = way.startsWith('.') ? way : `./${way}`, short = path.replace(/\.\w+$/, '');
  const names = [path, path, path, short, `${short}.js`];
  if (to.endsWith('/index.ts')) names.push(dirname(path) === '.' ? './' : dirname(path));
  if (to.startsWith('packages/')) names.push(`~/${to.slice(9)}`, `~/${to.slice(9).replace(/\.\w+$/, '')}`);
  if (to === 'packages/b/index.ts') names.push('@w/b', '@w/b');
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
  #last: readonly [string, string[] | undefined] | undefined;
  readonly #first: ReadonlyMap<string, string[]>;
  readonly d: Dice;
  readonly config: string;
  constructor(d: Dice, config: string, files: readonly string[] = FILES) {
    this.d = d;
    this.config = config;
    this.put('.gitignore', 'node_modules/\n.out/\n');
    this.put('oxlint.json', config);
    this.put('package.json', '{ "name": "world", "scripts": { "a": "echo \\"name\\": \\"@w/x\\"" } }');
    this.put('packages/b/package.json', '{ "name": "@w/b", "main": "index.ts" }');
    this.settle('./packages/*', './packages/a/f1.ts');
    this.install(true);
    mkdirSync(join(this.root, 'node_modules/@w'));
    symlinkSync('../../packages/b', join(this.root, 'node_modules/@w/b'));
    for (const f of files) if (d.rnd() < 0.8) this.write(f, file(d, f));
    this.git('init', '-q', '--template=');
    this.git('add', '-A');
    this.git('commit', '-qm', 'one');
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
  /** As a package manager does: the new folder is made elsewhere and takes the place of the old one. */
  install(whole: boolean): void {
    const at = join(this.root, 'node_modules/ext');
    this.put('node_modules/.new/package.json', '{ "name": "ext", "main": "i.js" }');
    this.put('node_modules/.new/i.js', `export const v = 1;\n${whole ? 'export default 2;\n' : ''}`);
    if (existsSync(at)) removeIn(this.root, 'node_modules/ext');
    renameSync(join(this.root, 'node_modules/.new'), at);
  }
  back(): string {
    const [f = '', was] = this.#last ?? [];
    if (was) this.write(f, was);
    else if (this.said.delete(f)) removeIn(this.root, f);
    this.#last = undefined;
    return `taken back ${f}`;
  }
  edit(): string {
    const { d } = this, f = d.pick(FILES), was = this.said.get(f), n = d.rnd();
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
      const other = this.config.replace(/(?<="import\/no-(?:cycle|self-import)": ")error/g, () => d.pick(['off', 'warn']));
      this.put('oxlint.json', d.rnd() < 0.5 ? this.config : other);
      return 'a rule';
    }
    if (n < 0.14) {
      this.git('checkout', '-qf', 'HEAD', '--', 'packages', 'apps');
      for (const [name, said] of this.#first) if (!name.startsWith('tools')) this.said.set(name, said);
      return 'the files of the commit';
    }
    if (was === undefined) { this.write(f, file(d, f)); return `new ${f}`; }
    if (n < 0.2) { removeIn(this.root, f); this.said.delete(f); return `gone ${f}`; }
    if (n < 0.29) { this.write(f, [...was, `// ${String(this.#i++)}`]); return `a comment ${f}`; }
    if (n < 0.33) { this.write(f, was); return `the same bytes ${f}`; }
    if (n < 0.43) {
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
      renameSync(at, join(root, other));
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
async function cold({ root, args: [config, roots, leftOut] }: Raced, [node = '', script = '']: readonly string[]): Promise<string[]> {
  const left = leftOut.split(',').filter(Boolean).flatMap((i) => ['--ignore-pattern', i]);
  const r = await run(node, [script, '-c', config, '--format', 'json', ...left, ...roots.split(',')], root);
  return list(field(parseJson(r.out), 'diagnostics'));
}

const small = (d: Dice): Raced => new World(d, readFileSync(join(HERE, '../../lint/oxlint.json'), 'utf8'));
interface Said { readonly us: number; readonly judged: number; readonly of: number; readonly got: string[] }
/** The program, and one lane in it. */
function talk(bin: string, tool: string, w: Raced): { readonly ask: () => Promise<Said>; readonly quit: () => void } {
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
    const said = /^0 (\d+) (\d+) (\w+) (?:\w{32} (\d+) )?(.*)$/.exec(await new Promise<string>((ok) => { waits.push(ok); p.stdin.write('ask 0\n'); }));
    const got = said?.[3] === 'listed' ? list(parseJson(said[5] ?? '')) : [`${said?.[3] ?? 'nothing'} ${said?.[5] ?? ''}`];
    return { us: Number(said?.[1]), judged: Number(said?.[2]), of: Number(said?.[4]), got };
  };
  return { ask, quit: () => { p.stdin.end(); } };
}

interface Sum { readonly wrong: string[]; readonly line: string }
/** `quiet`: a mistake is planted, and the first wrong answer is enough. */
async function random(bin: string, tool: string, seed: number, edits: number, quiet = false, make = small): Promise<Sum> {
  const d = throws(seed), w = make(d), wrong: string[] = [];
  const { ask, quit } = talk(bin, tool, w);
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
      if (d.rnd() < 0.2) {
        const before = await at(), early = ask();
        await wait(d.rnd() * 90);
        const second = w.edit(), one = !/^the files|^an installed/.test(second);
        what += `, ${second} while it works`;
        const { got } = await early, after = await at();
        if (one && !same(got, before) && !same(got, after)) differs(`${String(n)} ${what}, a mix`, got, after);
      }
      const { got, ...spent } = await ask(), want = await at();
      us += spent.us;
      judged += spent.judged;
      if (spent.judged < spent.of) few++;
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
    `in ${each(us / 1000)} ms, ${each(rings)} rings and ${each(red)} other findings of the import rules; not all files judged ${String(few)} times` };
}

/** Each is one thing that nobody tried, put into the small tree. */
const REFUSES: Readonly<Record<string, (w: World, config: string) => void>> = {
  'a link to a folder': (w) => { symlinkSync('../tools', join(w.root, 'packages/linked')); },
  'a link to a file': (w) => { symlinkSync('../tools/t0.ts', join(w.root, 'packages/linked.ts')); },
  'a file that is no text': (w) => { writeFileSync(join(w.root, 'apps/bytes.ts'), Buffer.from([0xff, 0xfe, 0x00])); },
  'a kind of file that has imports too': (w) => { w.put('apps/one.vue', '<script>debugger;</script>'); },
  'a list of its own of what is left out': (w) => { w.put('.eslintignore', 'packages'); },
  'a config that leaves files out': (w, config) => { w.put('oxlint.json', config.replace('{', '{ "ignorePatterns": ["packages"],')); },
  'a config that goes on elsewhere': (w, config) => { w.put('oxlint.json', config.replace('{', '{ "extends": ["./more.json"],')); w.put('more.json', '{}'); },
  'a rule that looks at other files': (w, config) => { w.put('oxlint.json', config.replace('"import/no-self-import"', '"import/max-dependencies"')); },
  'a tsconfig with more than one root': (w) => { w.put('tsconfig.json', '{ "compilerOptions": { "rootDirs": ["packages", "apps"] } }'); },
  'a tsconfig that begins elsewhere': (w) => { w.put('tsconfig.json', '{ "compilerOptions": { "baseUrl": "./packages" } }'); },
  'a tsconfig that goes on elsewhere': (w) => { w.put('packages/tsconfig.json', '{ "extends": "../base.json" }'); w.put('base.json', '{}'); },
};
async function refuses(bin: string, tool: string): Promise<number> {
  const config = readFileSync(join(HERE, '../../lint/oxlint.json'), 'utf8');
  let wrong = 0;
  for (const [i, [name, put]] of Object.entries(REFUSES).entries()) {
    const w = new World(throws(i), config);
    try {
      put(w, config);
      await wait(60);
      const { ask, quit } = talk(bin, tool, w), [first = 'nothing'] = (await ask()).got, ok = first.startsWith('cannot ');
      quit();
      if (!ok) wrong++;
      say(`${ok ? 'ok   ' : 'WRONG'} ${name}: ${first.slice(0, 120)}`);
    } finally {
      w.done();
    }
  }
  return wrong;
}

/** What is written over the tree, `null` for a file that goes; then it is asked. With `during`, that stands there only while the tool reads. */
type Step = Readonly<Record<string, string | null>>;
interface Case { readonly steps: readonly Step[]; readonly during?: Step }
const A = 'packages/a/a.ts', B = 'packages/a/b.ts', C = 'packages/a/c.ts', T = 'tools/t.mjs';
const takes = (what: string, from: string): string => `import ${what} from '${from}';\nuse(x);\n`;
const NO_DEFAULT = 'export const v = 1;\n', DEFAULT = 'export default 1;\n';
const paths = (all: string, odd: string): string => `{ "compilerOptions": { "allowJs": true, "paths": { "~/*": ["${all}"], "odd": ["${odd}"] } } }`;
/** A default that goes, in a file that is taken by this name. */
const goes = (name: string, f: string, more: Step = {}): Case =>
  ({ steps: [{ ...more, [A]: takes('x', name), [f]: DEFAULT }, { [f]: NO_DEFAULT }, { [f]: DEFAULT }] });
/**
 * The random tree holds a ring most of the time, and then everything is judged at each edit: what is wrong with judging a few files does not show.
 * These begin without one. Each step has to change what a cold run finds, or the case shows nothing.
 */
const CASES: Readonly<Record<string, Case>> = {
  'a type that becomes a value closes a ring': { steps: [
    { [A]: takes('type { v as x }', './b.ts') + NO_DEFAULT, [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT },
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT }, { [A]: takes('type { v as x }', './b.ts') + NO_DEFAULT }] },
  'a ring of three closes and opens': { steps: [
    { [A]: takes('{ v as x }', './b.ts') + NO_DEFAULT, [B]: takes('{ v as x }', './c.ts') + NO_DEFAULT, [C]: NO_DEFAULT },
    { [C]: takes('{ v as x }', './a.ts') + NO_DEFAULT }, { [C]: NO_DEFAULT }] },
  'a ring that its own file does not tell of': { steps: [
    { [A]: NO_DEFAULT, [B]: takes('{ v as x }', './a.ts') + NO_DEFAULT },
    { [A]: `// ${OFF} import/no-cycle\n${takes('{ v as x }', './b.ts')}${NO_DEFAULT}` }, { [A]: NO_DEFAULT }] },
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
  'a default that goes from a package': goes('@w/b', 'packages/b/main.api.ts', {
    'packages/b/package.json': '{ "name": "@w/b", "main": "main.api.ts" }',
  }),
  'a default that goes from the index of a folder': goes('./sub', 'packages/a/sub/index.ts'),
  'an alias that leads elsewhere': { steps: [
    { [A]: takes('x', '~/b.ts'), 'packages/b.ts': DEFAULT, 'apps/b.ts': NO_DEFAULT, 'tsconfig.json': paths('./packages/*', './nowhere.ts') },
    { 'tsconfig.json': paths('./apps/*', './nowhere.ts') }, { 'tsconfig.json': paths('./packages/*', './nowhere.ts') }] },
  'an installed package is another': { steps: [{ [A]: takes('x', 'ext') }, { 'node_modules/ext': 'less' }, { 'node_modules/ext': 'whole' }] },
  'what is left out has a fault': { steps: [{ [A]: DEFAULT, 'apps/off/o.ts': 'debugger;\n' }, { [A]: 'debugger;\n' }] },
  'a tsconfig is another while the tool reads': { during: { 'tsconfig.json': paths('./apps/*', './nowhere.ts') }, steps: [
    { [A]: takes('{ v as x }', '~/b.ts'), 'packages/b.ts': DEFAULT, 'apps/b.ts': NO_DEFAULT, 'tsconfig.json': paths('./packages/*', './nowhere.ts') },
    { [A]: takes('x', '~/b.ts') + takes('y', './none.ts') + 'debugger;\n' }] },
  'a file is there only while the tool reads': { during: { [B]: NO_DEFAULT }, steps: [
    { [A]: DEFAULT, 'packages/a/b.js': DEFAULT }, { [A]: `${takes('x', './b')}debugger;\n` }] },
};
/** What went wrong in one case. */
async function tryOne({ steps, during }: Case, bin: string, [node = '', script = '', library = '']: readonly string[], config: string): Promise<string[]> {
  const w = new World(throws(1), config, []), wrong: string[] = [];
  const put = (all: Step): void => {
    for (const [f, text] of Object.entries(all)) {
      if (f === 'node_modules/ext') w.install(text === 'whole');
      else if (typeof text === 'string') w.put(f, text);
      else removeIn(w.root, f);
    }
  };
  w.put('node_modules/.tool/package.json', '{ "type": "module" }');
  w.put('node_modules/.tool/dist/none.js', '');
  w.put('node_modules/.tool/real', script);
  w.put('node_modules/.tool/bin/oxlint.js', readFileSync(join(HERE, 'fixtures/ox-while.mjs'), 'utf8'));
  const plan = join(w.root, 'node_modules/.tool/during.json');
  const lane = talk(bin, [node, during ? join(w.root, 'node_modules/.tool/bin/oxlint.js') : script, library].join(','), w);
  let last = 'nothing yet';
  try {
    for (const [i, step] of steps.entries()) {
      put(step);
      if (during && i > 0) writeFileSync(plan, JSON.stringify(during));
      const { got } = await lane.ask(), want = (await cold(w, [node, script])).join('\n');
      if (want === last) wrong.push(`step ${String(i)}: a cold run finds the same as before, so this shows nothing`);
      if (want !== got.join('\n')) wrong.push(`step ${String(i)}: it said ${got.join(' | ').slice(0, 160)}; cold: ${want.slice(0, 160)}`);
      if (during && existsSync(plan)) wrong.push(`step ${String(i)}: the tool was not asked`);
      last = want;
    }
  } finally {
    lane.quit();
    w.done();
  }
  return wrong;
}
/** Every case, five at a time, and what went wrong, in the order of the list. */
async function cases(bin: string, tool: string, quiet = false): Promise<string[]> {
  const config = readFileSync(join(HERE, '../../lint/oxlint.json'), 'utf8'), todo = [...Object.entries(CASES).entries()], wrong: string[][] = [];
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let next = todo.shift(); next; next = todo.shift()) {
      const [i, [name, it]] = next, said = await tryOne(it, bin, tool.split(','), config);
      wrong[i] = said.map((x) => `${name}, ${x}`);
      if (!quiet) say(said.length === 0 ? `ok    ${name}` : said.map((x) => `WRONG ${name}, ${x}`).join('\n'));
    }
  }));
  return wrong.flat();
}

/** A name, then what is replaced by what. */
const PLANTS: readonly (readonly string[])[] = [
  ['`import type` and `import` are the same', 'clause.as_bytes(), spec.as_bytes()', 'spec.as_bytes()'],
  ['a file that is no TypeScript is left out', "end.strip_prefix(['m', 'c']).unwrap_or(end)", 'end'],
  ['a file in between that gives it on is not followed', 'if e.gives {\n                    todo', 'if false {\n                    todo'],
  ['a ring that opens is forgotten', '|| self.found.values().flatten().any(|l| is_ring(l))', ''],
  ['a ring that closes is told of one file', 'let again = ring &&', 'let again = false && ring &&'],
  ['a comment that hides a ring is not seen', '(self.files.values().any(|s| s.hides) ||', '(false ||'],
  ['a file outside the folders is not read', 'let run: Vec<String> = if self.all {',
    'self.stale.retain(|f| self.setup.roots.iter().any(|r| f.starts_with(r)));\n        let run: Vec<String> = if self.all {'],
  ['who imports a file that is gone is not asked again', 'self.stale.extend(ix.leading_to(f, homes)',
    'if false { break }\n            self.stale.extend(ix.leading_to(f, homes).into_iter().take(0)'],
  ['who takes a default is not asked again', 'if e.whole || e.gives || space {', 'if e.gives || space {'],
  ['who takes a module by its name is not asked again', 'if e.whole || e.gives || space {', 'if e.whole || e.gives {'],
  ['one that stops to give on a module is forgotten', 'before.contains(f) || ', ''],
  ['a setting changes nothing', 'self.all |= old.is_none_or(|c| c.key != new.key);', 'self.all |= old.is_none();'],
  ['an installed package changes nothing', 'if !same(&self.outside) {', 'if false {'],
  ['names by an alias are not followed', 'ix.lasts.entry(',
    'if e.to.starts_with(\'~\') { continue }\n                    ix.lasts.entry('],
  ['a name that a tsconfig gives is not followed', 'for (_, path) in homes.given.iter()', 'for (_, path) in homes.given.iter().take(0)'],
  ['a package of the tree is not followed', 'out.extend(names.iter()', 'out.extend(names.iter().take(0)'],
  ['an index is not found by its folder', 'if last(&at) == "index" {', 'if false {'],
  ['the ending has to be right', 'let name = name.split([\'.\', \'?\', \'#\']).next().unwrap_or_default();', ''],
  ['no last look after the tool', 'if !self.still() {', 'if false {'],
  ['what is left out is judged', '!is_small(last(file)) && !left_out', '!is_small(last(file))'],
];
async function plants(work: string, tool: string, share: string, edits: number): Promise<number> {
  const [mine = 0, of = 1] = share.split('/').map(Number), crate = join(work, 'race/lint'), source = join(work, 'crate/src/lint_ox.rs');
  mkdirSync(dirname(source), { recursive: true });
  cpSync(join(HERE, 'lint'), crate, { recursive: true });
  cpSync(join(HERE, '../crate/src'), dirname(source), { recursive: true });
  const was = readFileSync(join(HERE, '../crate/src/lint_ox.rs'), 'utf8');
  const texts = [['nothing planted'], ...PLANTS].map(([name = '', from = '', to = '']) => {
    const n = was.split(from).length - 1;
    if (from !== '' && n !== 1) throw new Error(`cannot plant "${name}": its words are there ${String(n)} times`);
    return { name, text: from === '' ? was : was.replace(from, () => to) };
  });
  let lived = 0;
  for (const [i, { name, text }] of texts.entries()) {
    if (i % of !== mine) continue;
    writeFileSync(source, text);
    const b = spawnSync('cargo', ['build', '--release', '--locked', '--quiet'], { cwd: crate, encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`"${name}" does not build:\n${b.stderr}`);
    const bin = join(crate, 'target/release/lint-race'), shown = await cases(bin, tool, true);
    const wrong = shown.length > 0 ? shown : (await random(bin, tool, 7, edits, true)).wrong, good = wrong.length > 0 === (i > 0);
    if (!good) lived++;
    say(`${good ? 'ok   ' : 'LIVED'} ${name}: ${(wrong[0] ?? 'every answer is right').slice(0, 220)}`);
  }
  return lived;
}

const [verb = '', program = '', tool = '', a = '', b = '', tree = '', config = '', roots = '', leftOut = ''] = process.argv.slice(2);
if (verb === 'random' || verb === 'tree') {
  const r = await random(program, tool, Number(a), Number(b), false, verb === 'tree' ? (d) => real(d, tree, [config, roots, leftOut]) : small);
  say(r.line);
  process.exitCode = r.wrong.length > 0 ? 1 : 0;
} else if (verb === 'cases') {
  const wrong = await cases(program, tool);
  say(`${String(Object.keys(CASES).length)} cases, ${String(wrong.length)} wrong`);
  process.exitCode = wrong.length > 0 ? 1 : 0;
} else if (verb === 'refuses') {
  process.exitCode = await refuses(program, tool) > 0 ? 1 : 0;
} else if (verb === 'plants') {
  const lived = await plants(program, tool, a, Number(b));
  say(`share ${a} of ${String(PLANTS.length)} mistakes planted, ${String(lived)} not caught`);
  process.exitCode = lived > 0 ? 1 : 0;
} else {
  process.stderr.write('use: ox.ts random|tree|cases|refuses|plants ...\n');
  process.exitCode = 64;
}
