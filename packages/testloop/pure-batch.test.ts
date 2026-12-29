import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeGraph } from './graph.ts';
import { runBatch, runPureBatch } from './pure-batch.ts';
import { scanPurity } from './pure-scan.ts';

const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
const passing = `${HEAD}test('adds', () => { assert.equal(1 + 1, 2); });\n`;
function repo(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'pure-batch-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  for (const [file, text] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
/** Why a module that a test loads is not pure, or '' when it is. */
function verdict(t: TestContext, module: string, use = ''): string {
  const root = repo(t, { 'm.ts': module, 'a.test.ts': `${HEAD}import * as m from './m.ts';\n${use}\ntest('t', () => { assert.ok(m); });\n` });
  return (scanPurity(makeGraph(root), ['a.test.ts'])[0]?.reasons ?? ['no verdict']).join('\n');
}

const PURE: Readonly<Record<string, string>> = {
  'functions and fixed values': "export const LIMIT = 3, NAME = 'x';\n"
      + "export const add = (a: number, b: number): number => a + b;\nexport function one(): number { let n = 0; n += 1; return n; }",
  'typed read-only state': "export const KINDS: ReadonlySet<string> = new Set(['a']);\n"
      + "export const RATES = { a: 1 } as const;\nexport const NONE = Object.freeze({});",
  'private state it only reads': "const seen = new Set(['a']);\nexport const has = (s: string): boolean => seen.has(s);",
  'hazards inside strings and comments': "// process.chdir('/')\nexport const NOTE = 'process.env.X = 1; setTimeout()';",
  'reads of the environment and files': "import { readFileSync } from 'node:fs';\n"
      + "export const read = (f: string): string => readFileSync(f, 'utf8') + String(process.env['HOME']);",
};
for (const [name, module] of Object.entries(PURE)) {
  test(`the scan proves ${name} pure`, (t) => { assert.equal(verdict(t, module), ''); });
}

const IMPURE: readonly (readonly [name: string, module: string, why: RegExp])[] = [
  ['a module counter', 'let n = 0;\nexport const next = (): number => ++n;', /m\.ts:1 keeps module state in let n/],
  ['a module cache', 'const cache = new Map<string, number>();\n'
      + 'export const put = (k: string): void => { cache.set(k, 1); };', /m\.ts:1 keeps an object in cache/],
  ['a second name in one statement', 'const LIMIT = 1, cache = new Map<string, number>();\n'
      + 'export const put = (k: string): void => { cache.set(k, LIMIT); };', /keeps an object in cache/],
  ['a counter in a closure', 'export const next = (() => { let n = 0; return (): number => ++n; })();', /keeps an object in next/],
  ['a default object', 'export default { n: 0 };', /exports a value/],
  ['an exported object', 'export const state = { n: 0 };', /keeps an object in state/],
  ['a cache handed to a helper', "const cache = ['a'];\nexport const go = (f: (c: string[]) => void): void => { f(cache); };", /keeps an object in cache/],
  ['a static counter', 'export class A {\n  static count = 0;\n}', /m\.ts:2 has a mutable static field/],
  ['state kept on a function', 'export function f(): void {}\nexport const g = (): void => { Object.assign(f, { n: 1 }); };', /changes f/],
  ['a file write', "import { writeFileSync } from 'node:fs';\nexport const w = (): void => { writeFileSync('x', ''); };", /imports writeFileSync from node:fs/],
  ['the whole fs module', "import * as fs from 'node:fs';\nexport const w = fs;", /imports \* from node:fs/],
  ['a child process', "import { spawn } from 'node:child_process';\nexport const s = (): unknown => spawn('ls');", /child_process/],
  ['a server', "import { createServer } from 'node:http';\nexport const s = (): unknown => createServer();", /imports node:http/],
  ['a package', "import x from 'left-pad';\nexport const y = (): unknown => x;", /imports left-pad/],
  ['an environment write', "export const w = (): void => { process.env['X'] = '1'; };", /writes process\.env/],
  ['an environment delete', "export const w = (): void => { delete process.env['X']; };", /writes process\.env/],
  ['an environment alias', 'export const env = (): unknown => process.env;', /hands out process\.env/],
  ['a folder change', "export const w = (): void => { process.chdir('/'); };", /uses process/],
  ['a computed process member', "export const w = (k: 'chdir'): void => { process[k]('/'); };", /uses process/],
  ['a global', 'export const w = (): void => { Reflect.set(globalThis, "x", 1); };', /reaches the global object/],
  ['a replaced builtin', 'export const w = (): void => { Math.random = () => 1; };', /replaces a builtin/],
  ['a redefined builtin', "export const w = (): void => { Object.defineProperty(Date, 'now', { value: () => 0 }); };", /edits a builtin/],
  ['an edited prototype', 'export const w = (): void => { Array.prototype.at = () => 1; };', /edits a builtin|replaces a builtin/],
  ['a builtin handed on', 'export const w = (f: (m: Math) => void): void => { f(Math); };', /hands out a builtin/],
  ['a timer', 'export const w = (): void => { setInterval(() => {}, 9); };', /starts timers/],
  ['the clock', 'export const now = (): number => Date.now();', /not deterministic/],
  ['a computed import', 'export const l = (p: string): Promise<unknown> => import(p);', /loads modules it computes/],
  ['a missing module', "import { x } from './gone.ts';\nexport const y = (): unknown => x;", /gone\.ts, which does not resolve/],
];
for (const [name, module, why] of IMPURE) {
  test(`the scan refuses ${name}`, (t) => { assert.match(verdict(t, module), why); });
}
test('the scan refuses a test that changes what it imports, hooks the root suite or loads another test', (t) => {
  assert.match(verdict(t, 'export const K: ReadonlySet<string> = new Set();', "import { K } from './m.ts';\n"
      + "Object.assign(K, { a: 1 });"), /a\.test\.ts:\d+ changes K/);
  assert.match(verdict(t, 'export const K = 1;', "import { after } from 'node:test';\nafter(() => {});"), /imports after from node:test/);
  const root = repo(t, { 'a.test.ts': passing, 'b.test.ts': `import './a.test.ts';\n${passing}` });
  assert.match(scanPurity(makeGraph(root), ['b.test.ts'])[0]?.reasons.join() ?? '', /loads another test file, a\.test\.ts/);
});

test('a module that a barrel loads but the test takes nothing from is judged only by what loading runs', (t) => {
  const barrel = (other: string): string => {
    const root = repo(t, { 'index.ts': "export { a } from './a.ts';\nexport { b } from './b.ts';\n", 'a.ts': 'export const a = 1;\n', 'b.ts': other,
      'a.test.ts': `${HEAD}import { a } from './index.ts';\ntest('a', () => { assert.equal(a, 1); });\n` });
    return (scanPurity(makeGraph(root), ['a.test.ts'])[0]?.reasons ?? ['no verdict']).join('\n');
  };
  assert.equal(barrel("export const b = (): void => { process.chdir('/'); };\n"), '');
  assert.match(barrel("export const b = 1;\nprocess.chdir('/');\n"), /b\.ts:2 uses process/);
  assert.match(barrel('export const b = 1;\nstart();\nfunction start(): void {}\n'), /b\.ts:1 runs code while it loads/);
});

test('pure files share one process, an impure file gets its own, and results keep their order', async (t) => {
  // The shared pid shows in the failure text of tests that fail on purpose.
  const pid = `${HEAD}test('pid', () => { assert.fail('pid ' + process.pid); });\n`;
  const root = repo(t, { 'a.test.ts': pid, 'b.test.ts': `${HEAD}test('env', () => { process.env['X'] = String(process.pid); `
      + `assert.fail('pid ' + process.env['X']); });\n`, 'c.test.ts': pid });
  const r = await runPureBatch({ root, files: ['a.test.ts', 'b.test.ts', 'c.test.ts'], concurrency: 2 });
  assert.deepEqual(r.purity.map((p) => p.pure), [true, false, true]);
  assert.deepEqual(r.results.map((x) => x.file), ['a.test.ts', 'b.test.ts', 'c.test.ts']);
  const [a, b, c] = r.results.map((x) => /pid (\d+)/.exec(x.errors.join())?.[1]);
  assert.ok(a);
  assert.equal(a, c);
  assert.notEqual(a, b);
  assert.equal(r.ok, false);
});
test('a batch of clean files is green, and an empty one is not', async (t) => {
  const root = repo(t, { 'a.test.ts': passing, 'b.test.ts': passing });
  const r = await runPureBatch({ root, files: ['a.test.ts', 'b.test.ts'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.results.map((x) => x.counts.pass), [1, 1]);
  assert.equal((await runPureBatch({ root, files: [] })).ok, false);
});

test('the command runs every mode, exits by the verdict and says why a file runs alone', (t) => {
  const root = repo(t, { 'a.test.ts': passing,
    'b.test.ts': `${HEAD}test('no', () => { process.env['X'] = '1'; delete process.env['X']; assert.fail('red'); });\n` });
  const cli = (...args: string[]): { status: number | null; stdout: string } =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'bin/siso-warp-test.ts'), ...args], { cwd: root, encoding: 'utf8' });
  for (const mode of ['--batch', '--isolate', '--warm']) {
    assert.equal(cli(mode, 'a.test.ts').status, 0, mode);
    const red = cli(mode, 'a.test.ts', 'b.test.ts');
    assert.equal(red.status, 1);
    assert.match(red.stdout, /PASS a\.test\.ts \(1\)\nFAIL b\.test\.ts/);
  }
  assert.match(cli('--why', 'a.test.ts', 'b.test.ts').stdout, /pure {3}a\.test\.ts\nalone {2}b\.test\.ts\n {2}b\.test\.ts:3 writes process\.env/);
  assert.equal(cli('--warm', '--isolate', 'a.test.ts').status, 2);
});

// The scan would refuse these; the batch runs them anyway to show the sentinel stands on its own.
const LEAKS: readonly (readonly [name: string, body: string, what: RegExp])[] = [
  ['the environment', "test('l', () => { process.env['LEAK'] = 'hush'; });", /bad\.test\.ts leaked env LEAK/],
  ['a global', "test('l', () => { Reflect.set(globalThis, '__leak', 1); });", /bad\.test\.ts leaked global __leak/],
  ['a timer', "test('l', () => { setInterval(() => {}, 1000); });", /bad\.test\.ts leaked a running timer/],
  ['a global while loading', "Reflect.set(globalThis, '__leak', 1); test('l', () => {});", /bad\.test\.ts leaked while loading/],
];
for (const [name, body, what] of LEAKS) {
  // Node runs files by name, so the clean file's name puts it before or after.
  for (const good of ['a.test.ts', 'z.test.ts']) {
    test(`the sentinel names the file that leaked ${name}, run ${good === 'a.test.ts' ? 'last' : 'first'}`, async (t) => {
      const root = repo(t, { 'bad.test.ts': `${HEAD}assert.ok(true);\n${body}\n`, [good]: passing });
      const bad = (await runBatch({ root, files: ['bad.test.ts', good], timeoutMs: 5000 })).find((r) => r.file === 'bad.test.ts');
      assert.equal(bad?.ok, false);
      assert.match(bad.errors[0] ?? '', what);
      assert.doesNotMatch(bad.errors.join(), /hush|hard cap/);
    });
  }
}
