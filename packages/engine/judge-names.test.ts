// judge-names: what a fresh build must say of the names each file gives and takes, from memory and from zero. judge-live.test.ts runs it.
//   ONEPASS_BIN=<onepass> node --test packages/engine/judge-names.test.ts       (more rounds: JUDGE_ROUNDS, other ones: JUDGE_SEED)
// Files are made of the forms below, each with its facts written beside it; then files change, come and go. With no build to judge it asks
// whether the judge objects to an answer that stopped moving, and to one that lost a fact of any kind.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { namedGraph } from './graph.api.ts';

/** Code and what it says; `#` is a number of its own, X a module. `e name kind keep`: the place is checked against the text instead. */
const FORMS: readonly (readonly [string, readonly string[]])[] = [
  ['export const a# = 1;', ['e a# v 0']], ['export function a#() {}', ['e a# v 0']], ['export class a# {}', ['e a# v 0']],
  ['export enum a# { x }', ['e a# n 0']], ['export type a# = 1;', ['e a# t 0']], ['export interface a# { x: 1 }', ['e a# t 0']],
  ['/** @public */\nexport const a# = 1;', ['e a# v 1']], ['/** plain */\nexport const a# = 1;', ['e a# v 0']],
  ['export const [a#, { k: b# }] = v;', ['e a# v 0']], ['const a# = 1;\nexport { a#, a# as b# };', ['e a# v 0', 'e b# v 0']],
  ['export interface a# { x: 1 }\nexport function b#(p: a#): void {}', ['e a# t 0', 'e b# v 0', 'i a# b#']],
  ['export interface a# { x: 1 }\nexport function b#() { const q: a# = v; return 1; }', ['e a# t 0', 'e b# v 0']],
  ['export type a# = 1;\nexport const b#: a# = 1;', ['e a# t 0', 'e b# v 0', 'i a# b#']],
  ['export const a# = 1;\nexport const b# = a#;', ['e a# v 0', 'e b# v 0', 'd a#|b#']],
  ["import { a# } from 'X';", ['m X', 'u X a#']], ["import { a# as b# } from 'X';", ['m X', 'u X a#']], ["import type { a# } from 'X';", ['m X', 'u X a#']],
  ["import a# from 'X';", ['m X', 'u X default']], ["import 'X';", ['m X']],
  ["import * as n# from 'X';\nn#.a#;", ['m X', 'n X n#', 'u X a#', 'q X n#']], ["import * as n# from 'X';\ncall(n#);", ['m X', 'n X n#', 'p X n#']],
  ["import * as n# from 'X';\nexport { n# };", ['m X', 'n X n#', 'e n# v 0', 'r n# X *']],
  ["import * as n# from 'X';\nconst { a# } = n#;", ['m X', 'n X n#', 'u X a#', 'q X n#']],
  ["import * as n# from 'X';\n{ const n# = 1; n#.a#; }", ['m X', 'n X n#']],
  ["export { a# } from 'X';", ['m X', 'e a# v 0', 'r a# X a#']], ["export { a# as b# } from 'X';", ['m X', 'e b# v 0', 'r b# X a#']],
  ["export * from 'X';", ['m X', 's X']], ["export * as n# from 'X';", ['m X', 'e n# v 0', 'r n# X *']],
  ["const { a# } = await import('X');", ['m X', 'u X a#']], ["void import('X').then(({ a# }) => a#);", ['m X', 'u X a#']],
  ["void import('X').then((m) => m.a#);", ['m X', 'u X default', 'u X a#']], ["void import('X');", ['m X', 'u X *']],
  ["lazy(() => import('X'));", ['m X', 'l X']], ["type a# = import('X').b#;", ['m X', 'u X b#']], ["type a# = typeof import('X');", ['m X']],
  ["require.resolve('X');", ["c require.resolve 'X'"]], ["new URL('./deep#', import.meta.url);", ['w ./deep#']], ["new URL('X', import.meta.url);", []],
  ["/** @import { a# } from 'X' */", ["c /** @import { a# } from 'X' */"]], ["// import { a# } from 'X';", []],
  ['const s# = "export const a# = 1;";', []], ['const s# = `\nexport const a# = 1;\n${1}`;', []],
];
interface Item { readonly form: number; readonly id: number; readonly to: string }
type Model = Map<string, Item[]>;
const fill = (s: string, i: Item): string => s.replaceAll('#', String(i.id)).replaceAll('X', `./${i.to}`);
const textOf = (l: readonly Item[]): string => `${l.map((i) => fill(FORMS[i.form]?.[0] ?? '', i)).join('\n')}\n`;
/** Facts are a set: a file that takes the same thing twice may say it once. */
const said = (f: string, i: Item): string[] => (FORMS[i.form]?.[1] ?? []).map((x) => `${f} ${fill(x, i)}`);
const truth = (m: Model): string[] => [...new Set([...m].flatMap(([f, l]) => l.flatMap((i) => said(f, i))))].toSorted();

/** The program's lines as facts; an export has to stand where it says it does. */
function facts(names: string, m: Model): string[] {
  const out = new Set<string>();
  let file = '', text = '';
  for (const line of names.split('\n')) {
    const w = line.split('\t');
    if (line === '') continue;
    if (w[0] === 'f') { file = w[1] ?? ''; text = textOf(m.get(file) ?? []); continue; }
    const at = Number(w[3]), here = w[0] !== 'e' || text.startsWith(w[1] ?? '?', at) && /\W$/.test(text.slice(0, at));
    out.add(`${file} ${w[0] === 'e' ? `e ${w[1]} ${w[2]} ${w[4]}${here ? '' : ' in another place'}` : w.join(' ')}`);
  }
  return [...out].toSorted();
}

type Answer = (root: string, m: Model) => readonly string[];
/** The first wrong answer in so many rounds, '' for none. */
function judge(answers: Readonly<Record<string, Answer>>, rounds: number, seed: number): string {
  const root = mkdtempSync('/tmp/sn-'), m: Model = new Map();
  let s = seed >>> 0, id = 0;
  const rnd = (n: number): number => { s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0; return Math.floor((s / 2 ** 32) * n); };
  const item = (form = rnd(FORMS.length)): Item => ({ form, id: ++id, to: `x${rnd(9)}.ts` });
  const write = (f: string, l: Item[]): void => {
    m.set(f, l);
    writeFileSync(join(root, f), textOf(l));
    utimesSync(join(root, f), 1_700_000_000, 1_700_000_000);
  };
  const some = (): string => [...m.keys()][rnd(m.size)] ?? '';
  try {
    mkdirSync(join(root, 'deep'));
    for (const i of FORMS.keys()) write(`form${i}.ts`, [item(i)]);
    for (let r = 0; r <= rounds; r++) {
      if (r > 0) {
        const f = some(), l = [...m.get(f) ?? []], way = rnd(5);
        if (way === 0) write(`${rnd(2) === 0 ? 'deep/' : ''}n${rnd(60)}.ts${rnd(3) === 0 ? 'x' : ''}`, Array.from({ length: rnd(6) }, () => item()));
        else if (way === 1 && m.size > 9) { m.delete(f); rmSync(join(root, f)); }
        else if (way === 2) write(f, l.toReversed());
        else { l.splice(rnd(l.length + 1), rnd(2), item()); write(f, l); }
      }
      const want = truth(m);
      for (const [name, answer] of Object.entries(answers)) {
        const got = answer(root, m), more = got.filter((x) => !want.includes(x)), less = want.filter((x) => !got.includes(x));
        if (more.length + less.length > 0) return `${name}, round ${r}: too much ${more.slice(0, 3).join(' | ')}; missing ${less.slice(0, 3).join(' | ')}`;
      }
    }
    return '';
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const BIN = process.env['ONEPASS_BIN'] ?? '', ROUNDS = Number(process.env['JUDGE_ROUNDS'] ?? 200), SEED = Number(process.env['JUDGE_SEED'] ?? 1);
if (BIN !== '') {
  test('the names this build tells are the ones written, kept and from zero, after every change', async () => {
    const dir = mkdtempSync('/tmp/sn-s'), env = { ...process.env, SISO_LIVE_DIR: dir };
    const server = spawn(BIN, ['live', 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    await new Promise<void>((done) => { server.once('exit', () => { done(); }); server.stderr.once('data', () => { done(); }); });
    try {
      const ask = (more: NodeJS.ProcessEnv): Answer => (root, m) => facts(namedGraph(BIN, root, {}, { ...env, ...more }).names, m);
      assert.equal(judge({ kept: ask({}), zero: ask({ SISO_LIVE_OFF: '1' }) }, ROUNDS, SEED), '');
      assert.equal(server.exitCode, null, 'the server answered to the end');
      process.stdout.write(`names: ${(ROUNDS + 1) * 2} answers compared, 0 different\n`);
    } finally {
      server.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the judge objects to names that stopped moving, and to one lost fact of any kind', () => {
  assert.equal(judge({ right: (_, m) => truth(m) }, 60, 3), '');
  let old: readonly string[] | undefined;
  assert.match(judge({ stale: (_, m) => (old ??= truth(m)) }, 60, 3), /^stale, round [1-9]/);
  for (const kind of ['c', 'd', 'e', 'i', 'l', 'm', 'n', 'p', 'q', 'r', 's', 'u', 'w']) {
    const without: Answer = (_, m) => { const t = truth(m), i = t.findIndex((x) => x.split(' ')[1] === kind); return t.filter((_x, k) => k !== i); };
    assert.match(judge({ blind: without }, 5, 3), new RegExp(`missing \\S+ ${kind} `), kind);
  }
  const m: Model = new Map([['a.ts', [{ form: 0, id: 1, to: 'x' }]]]);
  assert.deepEqual([facts('f\ta.ts\ne\ta1\tv\t13\t0', m), facts('f\ta.ts\ne\ta1\tv\t12\t0', m)], [['a.ts e a1 v 0'], ['a.ts e a1 v 0 in another place']]);
});
