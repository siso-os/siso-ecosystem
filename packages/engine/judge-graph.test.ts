// judge-graph: what the module graph of a fresh build must say, from memory and from zero. judge-live.test.ts runs it for every build.
//   ONEPASS_BIN=<onepass> node --test packages/engine/judge-graph.test.ts       (more rounds: JUDGE_ROUNDS, other ones: JUDGE_SEED)
// The judge makes a tree from a model, so it knows every edge without reading a line of code, then changes both, again and again.
// With no build to judge it asks whether the judge objects to a graph that stopped at an old answer, or lost one thing.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { moduleGraph, moduleSizes, type ModuleGraph } from './graph.api.ts';

/** One way to name a module in code, and the kind it is; null: it names none. `!`: the program cannot follow it. */
const FORMS: readonly (readonly [string, string | null])[] = [
  ["import { i1, type I2 } from 'X';", 'static'], ["import 'X';", 'static'], ["import type from 'X';", 'static'], ['import * as i3 from "X";', 'static'],
  ["import {\n  i4,\n  x as i5,\n} from 'X';", 'static'], ["import type { A } from 'X';", 'type'], ["import type A from 'X';", 'type'],
  ["import i6 from 'X' with { type: 'json' };", 'static'], ["export * from 'X';", 'reexport'], ["export * as q from 'X';", 'reexport'],
  ["export { a as b } from 'X';", 'reexport'], ["export type { C } from 'X';", 'reexport-type'], ["export type * from 'X';", 'reexport-type'],
  ["const d = await import('X');", 'dynamic'], ["import('X').then((m) => m.a);", 'dynamic'], ['void import(`X`);', 'dynamic'],
  ["type E = typeof import('X');", 'type'], ["type F = import('X').G<string>;", 'type'], ["new URL('X', import.meta.url);", 'url'],
  ["void import('X' + '');", '!'], ['void import(`X${1}`);', '!'],
  ["// import 'X';", null], ["/* export * from 'X'; */", null], ['const s = "import \'X\'";', null], ["const t = `\n import 'X' ${1}`;", null],
  ["const r = /import 'X'/;".replace('X', 'x'), null], ["other.import('X');", null], ["new URL('X', base);", null], ["export const from = 'X';", null],
];
/** The imports of names that nothing in the tree uses: every one without a use on its own line. */
const IDLE: ReadonlySet<number> = new Set(FORMS.flatMap(([code], i) => (/^import (?!type (?:\{|A)|')/.test(code) && !code.includes('used(') ? [i] : [])));
interface Item { form: number; spec: string; to: string | null | undefined }
type Model = Map<string, Item[]>;
const PACK = {
  'lib/one/package.json': { name: '@made/one', exports: {
    '.': './index.ts', './*': './src/*.ts', './deep/*': { types: './no.ts', import: './deep/*.ts' },
  } },
  'lib/two/package.json': { name: 'two', main: './main.ts' }, 'lib/three/package.json': { name: 'three' }, 'lib/fixtures/package.json': { name: 'zod' } };
/** Specifiers that mean the same whatever the tree holds. undefined: outside the repo; null: a file that is not there. */
const FIXED: readonly (readonly [string, string | null | undefined])[] = [
  ['node:fs', undefined], ['zod', undefined], ['@other/x', undefined],
  ['../../../../../../../up.ts', undefined],
  ['./gone.ts', null], ['/abs.ts', null], ['@made/one/nope', null], ['./facts.json', null],
];
const NAMED: readonly (readonly [string, string])[] = [
  ['@made/one', 'lib/one/index.ts'], ['@made/one/a', 'lib/one/src/a.ts'], ['@made/one/deep/b', 'lib/one/deep/b.ts'],
  ['two', 'lib/two/main.ts'], ['three', 'lib/three/index.ts'], ['three/x', 'lib/three/x.tsx'],
];

const textOf = (items: readonly Item[]): string => `${items.map((i) => (FORMS[i.form]?.[0] ?? '').replaceAll('X', i.spec)).join('\n')}\n`;

/** Every fact of the tree, from the model alone. */
function truth(m: Model): string[] {
  const out: string[] = [];
  for (const [file, items] of m) {
    let line = 1, size = 0;
    for (const { form, spec, to } of items) {
      const [code = '', kind = null] = FORMS[form] ?? [];
      const at = `${file}:${line}`;
      line += code.split('\n').length;
      if (!/^\/[/*]/.test(code)) size += code.split('\n').length;
      if (kind === null || (kind === 'url' && !/^\.\.?\/.*\.(?:tsx?|mts)$/.test(spec))) continue;
      if (kind === '!') out.push(`opaque ${at}`);
      else if (to === null || (to !== undefined && !m.has(to))) out.push(`broken ${at} ${spec}`);
      else if (to !== undefined) out.push(`${kind}${IDLE.has(form) ? ' idle' : ''} ${at} ${spec} -> ${to}`);
    }
    out.push(`file ${file} ${size}`);
  }
  return out.toSorted();
}

const rows = (g: ModuleGraph): string[] => [
  ...g.files.map((f) => `file ${f} ${g.sizes.get(f)}`),
  ...g.edges.map((e) => `${e.kind}${e.idle ? ' idle' : ''} ${e.from}:${e.line} ${e.spec} -> ${e.to}`),
  ...g.broken.map((b) => `broken ${b.from}:${b.line} ${b.spec}`), ...g.opaque.map((o) => `opaque ${o.from}:${o.line}`)].toSorted();

type Answer = (root: string, m: Model) => readonly string[];

/** Rounds until the first wrong answer; .wrong says what it was. */
function judge(answers: Readonly<Record<string, Answer>>, rounds: number, seed: number): { readonly round: number; readonly wrong: string } {
  const top = mkdtempSync('/tmp/sg-'), root = join(top, 'tree'), m: Model = new Map();
  let s = seed >>> 0;
  const rnd = (n: number): number => { s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0; return Math.floor((s / 2 ** 32) * n); };
  const pick = <T>(l: readonly T[]): T => { const x = l[rnd(l.length)]; if (x === undefined) throw new Error('nothing to pick'); return x; };
  /** Every file claims to be written at the same moment, so only its size, inode and time of change can tell. */
  const put = (f: string, text: string): void => {
    mkdirSync(join(root, dirname(f)), { recursive: true });
    writeFileSync(join(root, f), text);
    utimesSync(join(root, f), 1_700_000_000, 1_700_000_000);
  };
  const write = (f: string): void => { put(f, textOf(m.get(f) ?? [])); };
  /** What is written is one of several specifiers node would take to the same file. */
  const toward = (from: string, to: string): Item => {
    const r = relative(dirname(from), to), near = r.startsWith('.') ? r : `./${r}`;
    const ways = [near, near.replace(/\.(?:tsx?|mts)$/, '')];
    if (/\.tsx?$/.test(near)) ways.push(near.replace(/\.tsx?$/, '.js'));
    if (to.endsWith('/index.ts') && near !== './index.ts') ways.push(near.replace('/index.ts', ''));
    return { form: rnd(FORMS.length), spec: pick(ways), to };
  };
  const item = (from: string): Item => {
    const kind = rnd(5);
    if (kind === 0) { const [spec, to] = pick(FIXED); return { form: rnd(FORMS.length), spec, to }; }
    if (kind === 1) { const [spec, to] = pick(NAMED); return { form: rnd(FORMS.length), spec, to }; }
    return toward(from, pick([...m.keys()]));
  };
  const born = (): string => `${pick(['app', 'app/deep', 'lib/one/src', 'tools/x'])}/f${rnd(400)}${pick(['.ts', '.ts', '.tsx', '.mts'])}`;
  // One name has one file: ./f1.js means f1.ts or f1.tsx, and the model would have to know which wins.
  const free = (f: string): boolean => ![...m.keys()].some((k) => k.replace(/\.\w+$/, '') === f.replace(/\.\w+$/, ''));
  const add = (): void => { const f = born(); if (free(f)) { m.set(f, Array.from({ length: rnd(5) }, () => item(f))); write(f); } };
  const other = (): void => { const f = pick([...m.keys()]); (m.get(f) ?? []).splice(rnd(4), rnd(2), item(f)); write(f); };
  const changes: readonly (() => void)[] = [add, other, other, other,
    () => { const f = pick([...m.keys()]); m.delete(f); rmSync(join(root, f)); },
    () => {
      const f = pick([...m.keys()]), to = born();
      if (free(to)) { m.set(to, []); m.delete(f); renameSync(join(root, f), join(root, to)); write(to); }
    },
    // the same lines in another order: the size stays what it was
    () => { const f = pick([...m.keys()].filter((k) => (m.get(k)?.length ?? 0) > 1)); m.set(f, (m.get(f) ?? []).toReversed()); write(f); },
    () => { put(`${pick(['app', 'lib'])}/left-out/n${rnd(9)}.ts`, "import './nothing.ts';\n"); },
    () => { put(`app/note${rnd(9)}.md`, "import './x.ts'\n"); }, () => undefined];
  try {
    for (const [f, v] of Object.entries(PACK)) put(f, JSON.stringify(v));
    for (const [, f] of NAMED) { m.set(f, []); write(f); }
    m.set('app/index.ts', []);
    write('app/index.ts');
    for (const [i] of FORMS.entries()) {
      const f = `app/form${i}.ts`;
      m.set(f, [{ form: i, spec: './index.ts', to: 'app/index.ts' }, { form: i, spec: './gone.ts', to: null }]);
      write(f);
    }
    for (let i = 0; i < 40; i++) add();
    for (let r = 0; r <= rounds; r++) {
      if (r > 0) pick(changes)();
      const want = truth(m);
      for (const [name, answer] of Object.entries(answers)) {
        const got = answer(root, m), more = got.filter((x) => !want.includes(x)), less = want.filter((x) => !got.includes(x));
        if (more.length + less.length === 0 && got.length === want.length) continue;
        return { round: r, wrong: `${name}: too much ${more.slice(0, 3).join(' | ')}; missing ${less.slice(0, 3).join(' | ')}` };
      }
    }
    return { round: rounds, wrong: '' };
  } finally { rmSync(top, { recursive: true, force: true }); }
}

const BIN = process.env['ONEPASS_BIN'] ?? '', ROUNDS = Number(process.env['JUDGE_ROUNDS'] ?? 200), SEED = Number(process.env['JUDGE_SEED'] ?? 1);

if (BIN !== '') {
  test('the module graph of this build is the tree it was given, kept and from zero, after every change', async () => {
    const dir = mkdtempSync('/tmp/sg-s'), env = { ...process.env, SISO_LIVE_DIR: dir }, words = { skip: ['left-out'], unnamed: ['fixtures'] };
    const server = spawn(BIN, ['live', 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    await new Promise<void>((done) => { server.once('exit', () => { done(); }); server.stderr.once('data', () => { done(); }); });
    try {
      const ask = (more: NodeJS.ProcessEnv): Answer => (root) => rows(moduleGraph(BIN, root, words, { ...env, ...more }));
      const sized: Answer = (root) => {
        const g = moduleGraph(BIN, root, words, { ...env, SISO_LIVE_OFF: '1' }), sizes = moduleSizes(BIN, root, g.files);
        return rows({ ...g, sizes: new Map(g.files.map((f, i) => [f, sizes[i] ?? -1])) });
      };
      const answers = { kept: ask({}), zero: ask({ SISO_LIVE_OFF: '1' }), sized }, r = judge(answers, ROUNDS, SEED);
      assert.equal(r.wrong, '');
      process.stdout.write(`graph: ${(r.round + 1) * Object.keys(answers).length} answers compared, 0 different\n`);
      assert.equal(server.exitCode, null, 'the server answered to the end');
    } finally {
      server.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the judge objects to an answer that stopped moving, and to one that lost a single fact', () => {
  const right: Answer = (_, m) => truth(m);
  assert.equal(judge({ right }, 60, 3).wrong, '');
  let old: readonly string[] | undefined;
  const stale = judge({ stale: (_, m) => (old ??= truth(m)) }, 60, 3);
  assert.ok(stale.wrong !== '' && stale.round > 0, `stale: ${JSON.stringify(stale)}`);
  for (const lost of ['type ', 'reexport ', 'url ', 'opaque ', 'broken ', 'dynamic ', 'file ']) {
    const without: Answer = (_, m) => { const t = truth(m), i = t.findIndex((x) => x.startsWith(lost)); return t.filter((_x, k) => k !== i); };
    const blind = judge({ blind: without }, 60, 3);
    assert.match(blind.wrong, new RegExp(`missing ${lost}`), lost);
  }
});
