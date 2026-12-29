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
  'big numbers and what operators make of them': 'export const MASK = (1n << 64n) - 1n, MIX = 0x9e3779b97f4a7c15n;\n'
      + 'export const MAX = Number.MAX_SAFE_INTEGER;\nexport const BIG = BigInt(7);\nexport const HALF = (3 + 1) / 2;',
  'patterns without a cursor': "export const A = /a[(]b/iu;\nconst WORD = 'x|y';\nexport const B = new RegExp(`^${WORD}(?:a, b)$`, 'im');\n"
      + "export const C = new RegExp('x' + WORD);\nexport const D = new RegExp([\n  'a',\n  WORD,\n].join('|'));\nexport const E = new RegExp(A, 'u');",
  'plain sets it only looks at': "const SEEN = new Set(['a', \"b\", 3]);\nexport const all = (): string[] => [...SEEN].map(String);\n"
      + "export const more = (): number => { let n = 0; for (const s of SEEN) n += String(s).length; return n + new Set(SEEN).size; };\n"
      + "const LIST = ['a', 'b'];\nexport const list = (): string[] => [...LIST];\n"
      + "export const typed = (): number => SEEN.size;",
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
  ['a pattern with /g', 'export const WORD = /a/g;', /m\.ts:1 keeps an object in WORD/],
  ['a pattern with /y',
    'const WORD = /a/uy;\nexport const f = (s: string): boolean => (WORD.lastIndex = 0, WORD.exec(s) !== null);', /keeps an object in WORD/],
  ['a made pattern with g', "export const W = new RegExp('a, b', 'gi');", /keeps an object in W/],
  ['a made pattern with flags it cannot read', "const f = 'g';\nexport const W = new RegExp('a', f);", /keeps an object in W/],
  ['a pattern made of one with g', 'export const W = new RegExp(/a/g);', /keeps an object in W/],
  ['a pattern made of one with g or a text', "export const W = new RegExp('a' ? /a/g : 'b');", /keeps an object in W/],
  ['a pattern with more behind it', "export const W = new RegExp('a', 'i') && new Map();", /keeps an object in W/],
  ['a number with an object behind it', 'export const W = 0 || new Map();', /keeps an object in W/],
  ['a number with an object on the next line', 'export const W = 0\n  || new Map();', /keeps an object in W/],
  ['a big number with an object on the next line', 'export const W = 1n &&\n  { n: 0 };', /keeps an object in W/],
  ['a plain set handed to a helper', "const S = new Set(['a']);\nexport const go = (f: (s: Set<string>) => void): void => { f(S); };", /keeps an object in S/],
  ['a set of objects taken apart', 'const S = new Set([{ n: 0 }]);\nexport const all = (): { n: number }[] => [...S];', /keeps an object in S/],
  ['a list of objects taken apart', 'const S = [{ n: 0 }];\nexport const all = (): { n: number }[] => [...S];', /keeps an object in S/],
  ['a plain set under another name', "const S = new Set(['a']);\nexport { S as T };", /keeps an object in S/],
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

/** Why a.test.ts is not pure, or '' when it is. */
function whyNot(t: TestContext, files: Readonly<Record<string, string>>): string {
  return (scanPurity(makeGraph(repo(t, files)), ['a.test.ts'])[0]?.reasons ?? ['no verdict']).join('\n');
}
const uses = (how: string, use: string): string => `${HEAD}${how}\ntest('t', () => { assert.ok(${use}); });\n`;

test('planted barrel leak: a test is judged by the names it takes, and by everything once it could take everything', (t) => {
  const tree = {
    'pure.ts': 'export const pureHelper = (n: number): number => n + 1;\n',
    'io.ts': "import { spawn } from 'node:child_process';\n\nexport const spawnChild = (): unknown => spawn('ls');\n",
  };
  const list = "export { pureHelper } from './pure.ts';\nexport { spawnChild } from './io.ts';\n";
  const spawns = /^io\.ts:1 imports node:child_process, which it cannot follow$/m;
  const kinds: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    'names only': { 'index.ts': list },
    'names and code of its own': { 'index.ts': `${list}import { pureHelper as up } from './pure.ts';\nexport const two = (): number => up(1);\n` },
    'a barrel of a barrel': { 'index.ts': "export { pureHelper, spawnChild } from './inner.ts';\n", 'inner.ts': list },
  };
  for (const [kind, barrel] of Object.entries(kinds)) {
    const why = (how: string, use: string): string => whyNot(t, { ...tree, ...barrel, 'a.test.ts': uses(how, use) });
    assert.equal(why("import { pureHelper } from './index.ts';", 'pureHelper(1)'), '', kind);
    assert.equal(why("import { pureHelper as $up } from './index.ts';", '$up(1)'), '', kind);
    for (const [how, use] of [
      ["import { spawnChild } from './index.ts';", 'spawnChild'], ["import { pureHelper, spawnChild as go } from './index.ts';", 'pureHelper(1) && go'],
      ["import * as all from './index.ts';", 'all'], ["const all = await import('./index.ts');", 'all'],
      ["import 'node:path';\nexport * from './index.ts';", '1'],
      ["import * as all from './index.ts';\nimport { pureHelper } from './index.ts';", 'pureHelper(all ? 1 : 2)'],
    ] as const) assert.match(why(how, use), spawns, `${kind}: ${how}`);
  }
  // A name the barrel does not say where it is from, in any of the ways that can be, stands for all of it.
  const star = { ...tree, 'index.ts': "export * from './pure.ts';\nexport * from './io.ts';\n" };
  assert.match(whyNot(t, { ...star, 'a.test.ts': uses("import { pureHelper } from './index.ts';", 'pureHelper(1)') }), spawns);
  assert.match(whyNot(t, { ...tree, 'index.ts': list, 'a.test.ts': uses("import { gone } from './index.ts';", 'gone') }), spawns);
  assert.notEqual(whyNot(t, { ...tree, 'index.ts': "export { pureHelper as 'a name' } from './pure.ts';\nexport { spawnChild } from './io.ts';\n",
    'a.test.ts': uses("import { 'a name' as up } from './index.ts';", 'up(1)') }), '');
  assert.match(whyNot(t, { 'index.ts': "export { $go } from './io.ts';\n", 'io.ts': "import { spawn } from 'node:child_process';\nexport const $go = spawn;\n",
    'a.test.ts': uses("import { $go } from './index.ts';", '$go') }), spawns);
  assert.match(whyNot(t, { ...tree, 'index.ts': "export { writeFileSync } from 'node:fs';\nexport * from './pure.ts';\n",
    'a.test.ts': uses("import { writeFileSync } from './index.ts';", 'writeFileSync') }), /index\.ts:1 imports writeFileSync from node:fs/);
});

test('planted load-time leak: a module the test takes nothing from still runs what loading it runs', (t) => {
  const beside = (b: string, more = {}): string => whyNot(t, {
    'index.ts': "export { a } from './a.ts';\nexport { b } from './b.ts';\n", 'a.ts': 'export const a = 1;\n',
    'b.ts': b, 'reg.ts': 'export const reg = Object.freeze({});\nexport function hit(): void { process.chdir(\'/\'); }\n'
      + 'export function calm(): number { return 1; }\n',
    ...more, 'a.test.ts': uses("import { a } from './index.ts';", 'a') });
  for (const [code, why] of [
    ["export const b = (() => { process.chdir('/'); return 1; })();", /b\.ts:1 uses process/],
    ["function go(): number { process.chdir('/'); return 1; }\nexport const b = go();", /b\.ts:1 uses process/],
    ["const go = (): number => { process.chdir('/'); return 1; };\nconst alias = go;\nexport const b = [1].map(alias);", /b\.ts:1 uses process/],
    ["export const b = 1;\ntry { process.chdir('/'); } catch { /* go on */ }", /b\.ts:2 uses process/],
    ["export class b { static at = process.chdir('/'); }", /b\.ts:1 uses process/],
    ["export function b(): number { return 1; } process.chdir('/');\nfunction c(): void {\n}", /b\.ts:1 uses process/],
    ["import { hit } from './reg.ts';\nexport const b = [hit()];", /reg\.ts:2 uses process/],
    ["import * as all from './reg.ts';\nexport const b = all.hit();", /reg\.ts:2 uses process/],
    ["import { reg } from './reg.ts';\nexport const b = Object.assign(reg, { n: 1 });", /b\.ts:2 changes reg/],
    ["import { mkdirSync } from 'node:fs';\nexport const b = mkdirSync('x');", /b\.ts:1 imports mkdirSync from node:fs/],
    // Letters that take two places each: counted as one, what is blanked as `f` would be the line after it.
    [`const ${'\u{1D49C}'.repeat(30)} = 1;\nfunction f(): void {}\nexport const b = 1;\nprocess.chdir('/');`, /b\.ts:4 uses process/],
    ["import 'left-pad';\nexport const b = 1;", /b\.ts:1 imports left-pad/],
    ["export const b = Reflect.get(globalThis, 'process').chdir('/');", /b\.ts:1 uses process/],
  ] as const) assert.match(beside(code), why, code);
  for (const code of [
    "import { mkdirSync } from 'node:fs';\nexport function b(): void { mkdirSync('x'); process.chdir('/'); }", // made, never called
    "import { hit } from './reg.ts';\nexport const b = (): void => { hit(); };", "export const b = new Map([['k', [1, 2]]]);",
    "import { calm } from './reg.ts';\nexport class b { go(): void { calm(); setTimeout(() => {}, 1); } }",
  ]) assert.equal(beside(code), '', code);
});

test('an exported plain set is only read when every file that loads it only reads it', (t) => {
  const why = (how: string, use: string, more = {}): string =>
    whyNot(t, { 'm.ts': "export const KEYS = new Set(['a', 'b']);\nexport const known = (k: string): boolean => KEYS.has(k);\n",
      ...more, 'a.test.ts': uses(how, use) });
  assert.equal(why("import { known } from './m.ts';", "known('a')"), '');
  assert.equal(why("import { KEYS } from './m.ts';", "KEYS.has('a') && [...KEYS].length === KEYS.size"), '');
  for (const [how, use, more] of [
    ["import { KEYS } from './m.ts';", "KEYS.add('c')"], ["import { KEYS } from './m.ts';", 'Object.is(KEYS, 1)'],
    ["import { KEYS as K } from './m.ts';", "K.has('a')"],
    ["import * as m from './m.ts';", "Reflect.get(m, 'KEYS')"],
    ["import { known } from './n.ts';", "known('a')", { 'n.ts': "export { known } from './m.ts';\nexport * as all from './m.ts';\n" }],
    ["import { drop } from './n.ts';", 'drop', { 'n.ts': "import { KEYS } from './m.ts';\n"
      + "export const drop = (f: (s: Set<string>) => void): void => { f(KEYS); };\n" }],
  ] as const) assert.match(why(how, use, more), /m\.ts:1 keeps an object in KEYS/, `${how} ${use}`);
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
