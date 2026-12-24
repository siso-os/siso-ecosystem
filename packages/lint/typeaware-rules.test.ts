// Every rule of the type-aware lint still bites: one small project, one run of the real tool. Each rule has a file with a bad case, where it
// and no other rule must speak, and a twin without the mistake, where every rule must be silent. A rule that stops working in a new version of
// oxlint or tsgolint is red here; a name in the config proves nothing. Most cases are from tsgolint's own tests (THIRD_PARTY_NOTICES.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { field, isRecord, parseJson } from '../contract/contract.api.ts';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';

const CONFIG = join(KIT_ROOT, 'packages/lint/oxlint.typeaware.json');
/** Each case is a module: a script's names are seen by all files, and two cases would mix. */
interface Case { readonly bad: string; readonly twin: string }
const CASES: Readonly<Record<string, Case>> = {
  'no-floating-promises': {
    bad: "export function f(): void {\n  Promise.resolve('value');\n}\n",
    twin: "export async function f(): Promise<void> {\n  await Promise.resolve('value');\n}\n",
  },
  'no-misused-promises': {
    bad: 'declare function on(name: string, run: () => void): void;\non(\'start\', async () => {});\nexport {};\n',
    twin: 'declare function on(name: string, run: () => Promise<void>): void;\non(\'start\', async () => {});\nexport {};\n',
  },
  'await-thenable': { bad: "await 'value';\nexport {};\n", twin: "await Promise.resolve('value');\nexport {};\n" },
  'no-unnecessary-type-assertion': {
    bad: "const str: string = 'hello';\nexport const s = str as string;\n",
    twin: "const str: unknown = 'hello';\nexport const s = str as string;\n",
  },
  'no-base-to-string': { bad: 'export const s = ({}).toString();\n', twin: 'export const s = (1).toString();\n' },
  'restrict-template-expressions': {
    bad: 'declare const arg: number[];\nexport const msg = `arg = ${arg}`;\n',
    twin: 'declare const arg: number;\nexport const msg = `arg = ${arg}`;\n',
  },
  'require-array-sort-compare': {
    bad: 'export function f(a: number[]): void {\n  a.sort();\n}\n',
    twin: 'export function f(a: number[]): void {\n  a.sort((x, y) => x - y);\n}\n',
  },
  'unbound-method': {
    bad: 'class A {\n  n = 1;\n  m(): number { return this.n; }\n}\nexport const m = new A().m;\n',
    twin: 'class A {\n  n = 1;\n  m = (): number => this.n;\n}\nexport const m = new A().m;\n',
  },
  'no-misused-spread': { bad: "export const a = [...'test'];\n", twin: "export const a = [...['test']];\n" },
  'no-unnecessary-template-expression': {
    bad: 'export const s = `${1}`;\n',
    twin: 'declare const n: number;\nexport const s = `${n}`;\n',
  },
  'no-unnecessary-type-conversion': {
    bad: "export const s = String('asdf');\n",
    twin: 'declare const n: number;\nexport const s = String(n);\n',
  },
  'no-implied-eval': { bad: "setTimeout('x = 1', 0);\nexport {};\n", twin: 'setTimeout(() => {}, 0);\nexport {};\n' },
  'only-throw-error': {
    bad: "export function f(): never {\n  throw 'error';\n}\n",
    twin: "export function f(): never {\n  throw new Error('error');\n}\n",
  },
  'prefer-promise-reject-errors': {
    bad: "export const p = Promise.reject('foo');\n",
    twin: "export const p = Promise.reject(new Error('foo'));\n",
  },
  'no-array-delete': {
    bad: 'declare const arr: number[];\ndelete arr[0];\nexport {};\n',
    twin: 'declare const map: Record<string, number>;\ndelete map[0];\nexport {};\n',
  },
  'no-for-in-array': {
    bad: 'const z = [3, 4, 5];\nfor (const x in z) console.log(x);\nexport {};\n',
    twin: 'const z = { a: 3 };\nfor (const x in z) console.log(x);\nexport {};\n',
  },
  'no-unsafe-unary-minus': {
    bad: 'export const f = (a: any) => [(b: string) => -b, a].length;\n',
    twin: 'export const f = (a: any) => [(b: number) => -b, a].length;\n',
  },
  // oxlint's own defaults: not in our config, and yet they speak, so a repo's baseline holds them.
  'no-redundant-type-constituents': { bad: 'export type T = number | any;\n', twin: 'export type T = number | string;\n' },
  'no-meaningless-void-operator': {
    bad: 'function foo(): void {}\nvoid foo();\nexport {};\n',
    twin: 'function foo(): number { return 1; }\nvoid foo();\nexport {};\n',
  },
  'no-duplicate-type-constituents': { bad: 'export type T = 1 | 1;\n', twin: 'export type T = 1 | 2;\n' },
  'no-useless-default-assignment': {
    bad: "export function bar({ foo = '' }: { foo: string }): string {\n  return foo;\n}\n",
    twin: "export function bar({ foo = '' }: { foo?: string }): string {\n  return foo;\n}\n",
  },
};

test('every type-aware rule finds its planted mistake and leaves the twin alone', (t) => {
  const configured = Object.keys(Object(field(parseJson(readFileSync(CONFIG, 'utf8')), 'rules'))).map((r) => r.replace('typescript/', ''));
  assert.deepEqual(configured.filter((r) => !(r in CASES)), [], 'a rule in the config without a case here');
  const box = makeTmp(t, 'typeaware-rules');
  const compilerOptions = { noEmit: true, strict: true, types: [], target: 'es2023', lib: ['es2023', 'dom'], module: 'esnext' };
  put(box, { 'package.json': '{ "type": "module" }', 'tsconfig.json': JSON.stringify({ compilerOptions, include: ['*.ts'] }) });
  for (const [rule, { bad, twin }] of Object.entries(CASES)) assert.ok(/^(?:export|await) /m.test(bad) && /^(?:export|await) /m.test(twin), rule);
  for (const [rule, { bad, twin }] of Object.entries(CASES)) put(box, { [`${rule}.bad.ts`]: bad, [`${rule}.twin.ts`]: twin });

  const env = { ...process.env, OXLINT_TSGOLINT_PATH: join(KIT_ROOT, 'node_modules/.bin/tsgolint') };
  const r = spawnSync(join(KIT_ROOT, 'node_modules/.bin/oxlint'), ['-c', CONFIG, '--type-aware', '-f', 'json', '.'], { cwd: box, env, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr || r.stdout);
  const all = field(parseJson(r.stdout), 'diagnostics'), said = new Map<string, Set<string>>();
  assert.ok(Array.isArray(all));
  for (const d of all as unknown[]) {
    const file = isRecord(d) ? String(d['filename']) : '', rule = /^typescript\((.+)\)$/.exec(isRecord(d) ? String(d['code']) : '')?.[1];
    if (rule !== undefined) said.set(file, (said.get(file) ?? new Set()).add(rule));
  }
  const found = Object.fromEntries([...said].map(([file, rules]) => [file, [...rules].toSorted()]));
  assert.deepEqual(found, Object.fromEntries(Object.keys(CASES).map((rule) => [`${rule}.bad.ts`, [rule]])));
});
