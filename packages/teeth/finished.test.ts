// Catches: a test that ends its own process with exit 0, hides the tests after it, and is still taken for a pass by
// strict-test-assert or by a proof receipt.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { git, makeTmp, put } from '../../test-support/harness.ts';
import finished from './finished.ts';
import { check, mint, type Feature } from './prove-anti-forge.ts';

const HEAD = "import { after, test } from 'node:test'; import assert from 'node:assert'; void after;\n";
const RED = "test('hidden', () => { assert.equal(1, 2); });\n";
const EARLY: Readonly<Record<string, string>> = {
  'before-the-first': `process.exit(0);\n${RED}`,
  // A pause lets node report test a first, so the file does not look empty.
  'after-a-pause': `test('a', () => {}); test('b', async () => { await new Promise((r) => { setTimeout(r, 300); }); process.exit(0); });\n${RED}`,
  'in-an-after': "test('a', async () => { await new Promise((r) => { setTimeout(r, 300); }); }); after(() => { process.exit(0); });",
};
const WHOLE: Readonly<Record<string, string>> = {
  'whole': "test('a', () => { });",
  // Node files these tests under helper.ts, which never gets a summary of its own.
  'whole-by-a-helper': "import { add } from './helper.ts'; add();",
  'whole-with-a-child': "import { spawnSync } from 'node:child_process';\n"
    + "test('a', () => { assert.equal(spawnSync(process.execPath, ['-e', 'process.exit(0)']).status, 0); });",
  'whole-with-a-timer': "test('a', () => { setTimeout(() => {}, 400); });",
};
const files = (of: Readonly<Record<string, string>>): string[] => Object.keys(of).map((n) => `t/${n}.test.ts`);
const strict = (cwd: string, args: readonly string[]): Promise<{ code: number; err: string }> => new Promise((done) => {
  execFile(process.execPath, [join(import.meta.dirname, 'strict-test-assert.ts'), ...args], { cwd }, (e, _out, err) => {
    done({ code: e === null ? 0 : Number(e.code), err });
  });
});

test('the reporter names an announced file without its own summary, not a helper that defined a test', async () => {
  const at = (type: string, file: string, name?: string): unknown => ({ type, data: { file: resolve(file), name } });
  async function* events(): AsyncGenerator<unknown> {
    for (const f of ['a.test.ts', 'b.test.ts']) yield at('test:enqueue', f, f);
    yield at('test:enqueue', 'helper.ts', 'from the helper');
    yield at('test:summary', 'a.test.ts');
    yield { type: 'test:summary', data: { success: true } }; // the whole run's summary names no file and ends none
  }
  const said: string[] = [];
  for await (const line of finished(events())) said.push(line);
  assert.deepEqual(said, ['# unfinished b.test.ts\n']);
});

test('a file that ends before its tests are done is no pass', { concurrency: true }, async (t) => {
  const root = makeTmp(t, 'finished');
  put(root, {
    'package.json': { type: 'module' },
    't/helper.ts': "import { test } from 'node:test'; export const add = (): void => { test('from the helper', () => {}); };",
    ...Object.fromEntries(Object.entries({ ...EARLY, ...WHOLE }).map(([n, body]) => [`t/${n}.test.ts`, HEAD + body])),
  });
  const ONE = '--experimental-test-isolation=none';
  await Promise.all([
    t.test('strict-test-assert names each of them, and only them', async () => {
      const r = await strict(root, [...files(EARLY), ...files(WHOLE)]);
      assert.equal(r.code, 1);
      const named = /ended before all its tests were done: ([^\n;]+)/.exec(r.err)?.[1]?.split(', ') ?? [];
      assert.deepEqual(named.toSorted(), files(EARLY).toSorted(), r.err);
    }),
    t.test('whole files are green', async () => {
      assert.deepEqual((({ code, err }) => [code, err.includes('GREEN')])(await strict(root, files(WHOLE))), [0, true]);
    }),
    t.test('files that share one process: whole is green, an early end is red', async () => {
      const [whole, early] = await Promise.all([strict(root, [ONE, 't/whole.test.ts']), strict(root, [ONE, 't/after-a-pause.test.ts'])]);
      assert.deepEqual([whole.code, early.code], [0, 1], whole.err + early.err);
    }),
    t.test('a receipt of such a verifier is not proven, and says which file', () => {
      const repo = makeTmp(t, 'finished-proof');
      put(repo, { 'package.json': { type: 'module' }, 'a.test.ts': HEAD + (EARLY['after-a-pause'] ?? '') });
      git(repo, 'init', '-q');
      const f: Feature = { id: 'a.one', paths: ['a.test.ts'], verifier: ['node', '--test', 'a.test.ts'], planted: [] };
      mint(repo, f);
      assert.match(check(repo, f).why.join('\n'), /run 1 is not a clean pass \(ended before all its tests were done: a\.test\.ts, 1 tests, 0 fail/);
    }),
  ]);
});
