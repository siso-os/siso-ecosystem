// Catches: a test that ends its own process with exit 0, hides the tests after it, and is still taken for a pass by
// strict-test-assert or by a proof receipt.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { git, makeTmp, put } from '../../test-support/harness.ts';
import { check, mint, type Feature } from './prove-anti-forge.ts';

// Named from the root, so a change to the command is also scored by the test below that runs it.
const STRICT = join(import.meta.dirname, '../..', 'packages/teeth/strict-test-assert.ts');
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
  execFile(process.execPath, [STRICT, ...args], { cwd }, (e, _out, err) => {
    done({ code: e === null ? 0 : Number(e.code), err });
  });
});

test('a file that ends before its tests are done is no pass', { concurrency: true }, async (t) => {
  const root = makeTmp(t, 'ended-early');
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
      const named = /([^;\n]*) ended before all its tests were done/.exec(r.err)?.[1]?.match(/\S+\.test\.ts/g) ?? [];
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
      const repo = makeTmp(t, 'ended-early-proof');
      put(repo, { 'package.json': { type: 'module' }, 'a.test.ts': HEAD + (EARLY['after-a-pause'] ?? '') });
      git(repo, 'init', '-q');
      const f: Feature = { id: 'a.one', paths: ['a.test.ts'], verifier: ['node', '--test', 'a.test.ts'], planted: [] };
      mint(repo, f);
      assert.match(check(repo, f).why.join('\n'),
        /run 1 is not a clean pass \(a\.test\.ts ended before all its tests were done, or has none: exit 0 is no GREEN, 1 tests, 0 fail/);
    }),
  ]);
});

test('stored reports cannot count zero assertions, skipped cases or inflated pass totals as success', async (t) => {
  const root = makeTmp(t, 'observations');
  const good = { tests: 2, pass: 2, fail: 0, assertions: 3 };
  put(root, {
    'good.json': good, 'none.json': { ...good, assertions: 0 }, 'skip.json': { ...good, pass: 0, skipped: 2 },
    'inflated.json': { ...good, pass: 3 }, 'none.tap': '# tests 2\n# pass 2\n# fail 0\n# assertions 0\n',
  });
  for (const file of ['good.json', 'none.json', 'skip.json', 'inflated.json', 'none.tap']) {
    const result = await strict(root, ['--from', file]);
    assert.equal(result.code, file === 'good.json' ? 0 : 1, file + result.err);
  }
});
