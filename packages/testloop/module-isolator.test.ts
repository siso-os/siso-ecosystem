import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runIsolated } from './module-isolator.ts';
import type { FileResult } from './exec.ts';

const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
const clean = `${HEAD}test('clean', () => { assert.equal(1 + 1, 2); });\n`;
function run(t: TestContext, files: Readonly<Record<string, string>>): Promise<FileResult[]> {
  const root = mkdtempSync(join(tmpdir(), 'isolator-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  return runIsolated({ root, files: Object.keys(files).filter((f) => f.endsWith('.test.ts')) });
}

test('two files that change one module counter each see their own, in one process', async (t) => {
  const body = `${HEAD}import { bump } from './deep.ts';\n`
    + `test('fresh', () => { assert.equal(bump(), 1); assert.equal(bump(), 2); });\ntest('pid', () => { assert.fail('pid ' + process.pid); });\n`;
  const r = await run(t, {
    'counter.ts': 'let counter = 0;\nexport const bump = (): number => ++counter;\n', 'deep.ts': "export { bump } from './counter.ts';\n",
    'a.test.ts': body, 'b.test.ts': body,
  });
  assert.deepEqual(r.map((x) => [x.counts.pass, x.counts.fail]), [[1, 1], [1, 1]]);
  const [a, b] = r.map((x) => /pid (\d+)/.exec(x.errors.join())?.[1]);
  assert.ok(a);
  assert.equal(a, b);
});
test('one file still shares a module between its own imports, by any path and lazily', async (t) => {
  const r = await run(t, {
    'counter.ts': 'let counter = 0;\nexport const bump = (): number => ++counter;\n', 'deep.ts': "export { bump } from './counter.ts';\n",
    'a.test.ts': `${HEAD}import { bump } from './counter.ts';\nimport * as deep from './deep.ts';\ntest('same', async () => {
      assert.equal(bump(), 1); assert.equal(deep.bump(), 2); assert.equal((await import('./counter.ts')).bump(), 3); });\n`,
  });
  assert.deepEqual(r.map((x) => [x.ok, x.errors]), [[true, []]]);
});

const LEAKS: readonly (readonly [name: string, body: string, what: string])[] = [
  ['a new global', "test('l', () => { Reflect.set(globalThis, '__leak', 1); });", 'global __leak'],
  ['a replaced global', "test('l', () => { globalThis.fetch = async () => new Response(); });", 'global fetch'],
  ['an environment value', "test('l', () => { process.env['LEAK'] = 'hush'; });", 'env LEAK'],
  ['the folder', "test('l', () => { process.chdir('/'); });", 'cwd'],
  ['a timer', "test('l', () => { setInterval(() => {}, 1000); });", 'open Timeout'],
  ['a global while loading', "Reflect.set(globalThis, '__leak', 1); test('l', () => {});", 'global __leak'],
];
for (const [name, body, what] of LEAKS) {
  // Node runs files by name, so the clean file's name puts it before or after.
  for (const good of ['a.test.ts', 'z.test.ts']) {
    test(`a leak of ${name} fails the file that made it, run ${good === 'a.test.ts' ? 'last' : 'first'}`, async (t) => {
      const r = await run(t, { 'bad.test.ts': `${HEAD}assert.ok(true);\n${body}\n`, [good]: clean });
      const bad = r.find((x) => x.file === 'bad.test.ts');
      assert.equal(bad?.ok, false);
      assert.equal(bad.errors[0], `bad.test.ts leaked ${what}`);
      assert.doesNotMatch(r.flatMap((x) => x.errors).join(), /hush|hard cap|[az]\.test\.ts leaked/);
    });
  }
}
test('a file that puts back what it changed is clean', async (t) => {
  const r = await run(t, {
    'a.test.ts': `${HEAD}test('tidy', (t) => { process.env['TIDY'] = '1';\n`
      + `t.after(() => { delete process.env['TIDY']; }); assert.ok(true); });\n`,
    'b.test.ts': clean,
  });
  assert.deepEqual(r.map((x) => [x.ok, x.errors]), [[true, []], [true, []]]);
});
test('a CommonJS module, which cannot be copied, is refused by name', async (t) => {
  const r = await run(t, {
    's.cjs': 'module.exports = { n: 0 };\n',
    'a.test.ts': `import { createRequire } from 'node:module';\n${HEAD}test('r', () => { assert.ok(createRequire(import.meta.url)('./s.cjs')); });\n`,
  });
  assert.equal(r[0]?.ok, false);
  assert.match(r[0].errors.join(), /a\.test\.ts requires \.\/s\.cjs: CommonJS modules have one copy per process/);
});
