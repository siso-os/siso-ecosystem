// Catches: a change that dependents can see called a private one (a false skip), and a comment or private body that sets off everything.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyChange, computeSemanticHash, shouldInvalidateDependents, shouldRunDirectTests, type SemanticChange } from './index.ts';

const BASE = `import { join } from 'node:path';
import type { Money } from './money.ts';
/** Adds. */
export const LIMIT = 10;
const STEP = 2;
interface Row { readonly id: string; readonly price: Money }
function hidden(n: number): number { return n * STEP; }
export function add(a: number, b = 1): number { return hidden(a) + b; }
export function inferred(a: number) { return helper(a); }
function helper(a: number) { return a + 1; }
export const arrow = (x: string): string => join(x, 'a');
export class Shop {
  #open = true;
  readonly rows: Row[] = [];
  constructor(readonly name: string) { this.#open = name !== ''; }
  find(id: string): Row | undefined { return this.rows.find((r) => r.id === id); }
  private log(m: string): void { this.rows.length = m.length; }
}
export { hidden as shown };
export default function main(): void { add(1); }
if (import.meta.main) main();
`;
const edit = (from: string, to: string, base = BASE): string => {
  assert.equal(base.split(from).length, 2, `"${from}" stands in the source once`);
  return base.replace(from, () => to);
};

const cases: readonly [name: string, from: string, to: string, change: SemanticChange][] = [
  ['a comment', '/** Adds. */', '// Something else, export const X = 1', 'comment_only'],
  ['a comment gone', '/** Adds. */\n', '', 'comment_only'],
  ['layout', 'return n * STEP;', '\n    return  n*STEP ;\n', 'comment_only'],
  ['the body of a private function', 'n * STEP', 'n + STEP', 'body_only'],
  ['the body of an exported function that says its type', 'hidden(a) + b', 'hidden(a) - b', 'body_only'],
  ['the body of an exported arrow', "join(x, 'a')", "join(x, 'b')", 'body_only'],
  ['the body of a method', 'r.id === id', 'r.id !== id', 'body_only'],
  ['the body of a constructor', "name !== ''", "name === ''", 'body_only'],
  ['a private constant that only bodies read', 'STEP = 2', 'STEP = 3', 'body_only'],
  ['what runs only as a program', 'if (import.meta.main) main();', 'if (import.meta.main) { main(); main(); }', 'body_only'],
  ['a compiler directive in a body', '{ return n * STEP; }', '{\n// @ts-expect-error\nreturn n * STEP; }', 'body_only'],
  ['a return that lost its value to a line break', 'return n * STEP;', 'return\n n * STEP;', 'body_only'],
  ['an exported return type', 'b = 1): number', 'b = 1): number | string', 'interface'],
  ['a parameter type', 'add(a: number', 'add(a: bigint', 'interface'],
  ['a parameter default', 'b = 1)', 'b = 2)', 'interface'],
  ['an exported literal', 'LIMIT = 10', 'LIMIT = 11', 'interface'],
  ['the body behind an inferred type', 'helper(a); }', '[helper(a)]; }', 'interface'],
  ['a private function behind an inferred type', 'return a + 1', "return a + '1'", 'interface'],
  ['a private type in an exported signature', 'readonly id: string;', 'readonly id: number;', 'interface'],
  ['where a type in a signature comes from', "Money } from './money.ts'", "Money } from './cash.ts'", 'interface'],
  ['a method signature', 'Row | undefined', 'Row | null', 'interface'],
  ['a parameter property', 'readonly name: string', 'name: string', 'interface'],
  ['the default export', 'export default function main(): void', 'export default function main(): number', 'interface'],
  ['another default export', 'export default function main', 'export default hidden;\nfunction main', 'interface'],
  ['the name of an export', 'hidden as shown', 'hidden as seen', 'interface'],
  ['an export more', 'export { hidden as shown };', "export { hidden as shown };\nexport type { A } from './a.ts';", 'interface'],
  ['a global type', 'const STEP', 'declare global { interface Window { a: 1 } }\nconst STEP', 'interface'],
  ['a call on load', 'const STEP = 2;', 'const STEP = 2;\nadd(1);', 'side_effect'],
  ['an assignment on load', 'const STEP = 2;', 'const STEP = 2;\nprocess.title = `a`;', 'side_effect'],
  ['a call in a private initializer', 'STEP = 2', 'STEP = add(2)', 'side_effect'],
  ['a static block', '#open = true;', '#open = true; static { add(1); }', 'side_effect'],
  ['a module more on load', "from 'node:path';", "from 'node:path';\nimport './setup.ts';", 'side_effect'],
  ['a re-export that loads', 'export { hidden as shown };', "export { hidden as shown };\nexport * from './a.ts';", 'side_effect'],
];
for (const [name, from, to, want] of cases) {
  test(`${name}: ${want}`, () => {
    const after = edit(from, to);
    assert.equal(classifyChange(BASE, after, 'a.ts'), want);
    assert.equal(classifyChange(after, BASE, 'a.ts'), want, 'and the way back');
    const a = computeSemanticHash(BASE, 'a.ts'), b = computeSemanticHash(after, 'a.ts');
    assert.ok(a.exact && b.exact);
    assert.equal(a.interfaceHash === b.interfaceHash, want === 'comment_only' || want === 'body_only');
    assert.equal(a.implHash === b.implHash, want === 'comment_only');
  });
}

test('a body called on load, and one deeper, is what the module does on load', () => {
  const src = 'export const a = 1;\nfunction one(): void { two(); }\nfunction two(): void { process.title = "a"; }\none();\n';
  assert.equal(classifyChange(src, edit('"a"', '"b"', src), 'a.ts'), 'side_effect');
  assert.equal(computeSemanticHash(src, 'a.ts').hasSideEffects, true);
  assert.equal(computeSemanticHash(BASE, 'a.ts').hasSideEffects, false);
});

test('one member without a type makes every body of the class count', () => {
  const src = 'export class A { #n = 1; get() { return this.#n; } set(): void { this.#n = 2; } }\n';
  assert.equal(classifyChange(src, edit('#n = 1', "#n = 'a'", src), 'a.ts'), 'interface');
  assert.equal(classifyChange(src, edit('this.#n = 2', 'this.#n = 3', src), 'a.ts'), 'interface');
});

test('text in templates, patterns and JSX is not layout or a comment', () => {
  for (const [name, a, b] of [
    ['a.ts', 'const f = (): string => `a // b`;', 'const f = (): string => `a // c`;'],
    ['a.ts', 'const f = (): RegExp => /a\\/\\/b/;', 'const f = (): RegExp => /a\\/\\/c/;'],
    ['a.tsx', 'const f = (): X => <p>a  b</p>;', 'const f = (): X => <p>a b</p>;'],
  ] as const) assert.equal(classifyChange(`${a}\nexport {};`, `${b}\nexport {};`, name), 'body_only', a);
});

test('in doubt it is an interface: broken source, other files, scripts, types in JavaScript comments', () => {
  assert.equal(classifyChange('export const a = 1;', 'export const a = ;', 'a.ts'), 'interface');
  assert.equal(classifyChange('{"a":1}', '{ "a":1}', 'a.json'), 'interface');
  assert.equal(classifyChange('type A = 1;', 'type A = 2;', 'a.d.ts'), 'interface');
  const js = '/** @returns {number} */\nexport function a() { return b(); }\n';
  assert.equal(classifyChange(js, js.replace('number', 'string'), 'a.js'), 'interface');
  assert.equal(classifyChange(js, js.replace('/**', '/** A.'), 'a.ts'), 'comment_only');
});

test('who has to run again', () => {
  const rows: [SemanticChange, direct: boolean, typecheck: boolean, runtime: boolean, reader: boolean][] = [
    ['none', false, false, false, true], ['comment_only', false, false, false, true], ['body_only', true, false, true, true],
    ['interface', true, true, true, true], ['side_effect', true, true, true, true],
  ];
  for (const [change, direct, typecheck, runtime, reader] of rows) {
    assert.deepEqual([shouldRunDirectTests(change), shouldInvalidateDependents(change, 'typecheck'), shouldInvalidateDependents(change, 'runtime-test'),
      shouldInvalidateDependents(change, 'runtime-test', { isSourceReadingMetaTest: true })], [direct, typecheck, runtime, reader], change);
  }
});

test('planted bug: a - b for a + b stops the type check of the dependents and never their tests', () => {
  const typed = 'export function sum(a: number, b: number): number { return a + b; }\n', bug = edit('a + b', 'a - b', typed);
  assert.equal(computeSemanticHash(typed, 'a.ts').interfaceHash, computeSemanticHash(bug, 'a.ts').interfaceHash);
  const change = classifyChange(typed, bug, 'a.ts');
  assert.equal(change, 'body_only');
  assert.equal(shouldInvalidateDependents(change, 'typecheck'), false);
  assert.equal(shouldInvalidateDependents(change, 'runtime-test'), true);
  const inferred = classifyChange(typed.replace('): number', ')'), bug.replace('): number', ')'), 'a.ts');
  assert.equal(inferred, 'interface', 'without a return type the body may decide the type');
  assert.equal(shouldInvalidateDependents(inferred, 'typecheck'), true);
});
