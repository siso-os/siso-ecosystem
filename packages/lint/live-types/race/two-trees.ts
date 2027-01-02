// The door's steps with two worktrees in one program, with everything outside this file asked of a Door.
import { mapBounded } from '../../../contract/contract.api.ts';
import type { Run } from './race.api.ts';

/** Every step names its tree: neither may ever get the other's answer. */
export interface Door {
  readonly ask: (tree: string) => Promise<Run>; readonly same: (name: string, tree: string) => Promise<void>;
  readonly check: (ok: boolean, line: string) => void; readonly told: (name: string, r: Run) => string;
  readonly put: (f: string, text: string, tree: string) => void; readonly gone: (f: string, tree: string) => void;
  readonly rename: (from: string, to: string) => void; readonly residents: () => Promise<number[]>;
}
/** The program cannot tell: the caller asks Microsoft's compiler. */
export const CANNOT = 75;

/** Each step makes the same paths mean something else in each tree. */
export async function twoTrees(d: Door, tree: string, second: string): Promise<void> {
  const both = async (name: string): Promise<void> => { await d.same(`${name}: tree 1`, tree); await d.same(`${name}: tree 2`, second); };
  await both('two trees');
  const [pid] = await d.residents();
  d.put('live-e/x.ts', "export const x = 'text';\n", tree);
  d.put('live-e/y.ts', "import { x } from './x.ts';\nexport const y: number = x;\n", tree);
  d.put('live-e/x.ts', 'export const x = 1;\n', second);
  d.put('live-e/y.ts', "import { x } from './x.ts';\nexport const y: number = x;\n", second);
  await both('the same path, other text');
  const alone = [await d.ask(tree), await d.ask(second)];
  const mixed = await mapBounded(Array.from({ length: 12 }, (_, i) => i % 2), 12, async (i) => ({ i, r: await d.ask(i ? second : tree) }));
  const right = mixed.every(({ i, r }) => r.code !== CANNOT && r.out === alone[i]?.out && r.out.includes('live-e/y.ts') === (i === 0));
  d.check(right, '12 ask at once, half in each tree');
  d.put('live-e/x.ts', 'export const x = 1;\n', tree);
  d.put('live-e/x.ts', "export const x = 'text';\n", second);
  await both('the texts change places');
  for (let i = 0; i < 60; i++) {
    d.put(`live-f/f${i}.ts`, `export const f: number = ${i % 9 === 0 ? "'x'" : i};\n`, tree);
    d.put(`live-f/f${i}.ts`, `export const f: number = ${i % 7 === 0 ? "'x'" : i};\n`, second);
  }
  await both('60 files at once in each, as a branch switch writes them');
  const aside = `${second}-aside`, asked = d.ask(second);
  d.rename(second, aside);
  const late = await asked;
  d.check(!/live-f\/f9\.ts/.test(late.out), d.told('a tree is removed while it is asked, and never gets the answer of tree 1', late));
  await d.same('the other tree goes on', tree);
  d.rename(aside, second);
  await both('it comes back');
  for (const it of [tree, second]) for (const f of ['live-e', 'live-f']) d.gone(f, it);
  await both('and all of it goes');
  d.check(pid !== undefined && (await d.residents())[0] === pid, 'all in one program');
}
