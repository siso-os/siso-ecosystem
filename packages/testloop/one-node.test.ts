// A test file that runs alone has one node, not two. Each way it can end badly must be as red as with a second node watching it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { mapBounded } from '../contract/contract.api.ts';
import { ONE_NODE } from './exec.ts';
import { invoke } from './index.ts';
import type { FileResult, Isolation } from './index.ts';

const HEAD = "import { after, describe, test } from 'node:test'; import assert from 'node:assert/strict';\n";
const FILES: Readonly<Record<string, string>> = {
  green: "test('a', () => {}); describe('s', () => { test('b', async (t) => { await t.test('c', () => {}); }); });",
  fails: "test('a', () => { assert.equal(1, 2); }); test('b', () => {});",
  skips: "const not = ['skip', 'todo'].map((k) => ({ [k]: true })); test('a', () => {}); test('b', not[0], () => {}); test('c', not[1], () => {});",
  none: '',
  'ends-as-it-loads': "test('a', () => {}); process.exit(0);",
  'ends-halfway': "test('a', () => {}); test('b', async () => { await new Promise((r) => { setTimeout(r, 200); }); process.exit(0); });\n"
    + "test('c', () => { assert.equal(1, 2); });",
  'does-not-load': "await import('./gone.ts');",
  'exit-code': "test('a', () => { process.exitCode = 3; });",
  'throws-after': "test('a', () => {}); after(() => { throw new Error('after all'); });",
  'throws-late': "test('a', () => { setTimeout(() => { throw new Error('late'); }, 20); });",
  'loses-a-promise': "test('a', () => { void Promise.reject(new Error('lost')); });",
  hangs: "test('a', () => new Promise((r) => { setTimeout(r, 3000); })); test('b', () => {});",
};
const reporter = join(import.meta.dirname, 'reporter.ts');
const fileOf = (name: string): string => `t/${name}.test.ts`;
function repo(t: TestContext, files = FILES): string {
  const root = makeTmp(t, 'one-node');
  put(root, { 'package.json': { type: 'module' }, ...Object.fromEntries(Object.entries(files).map(([name, body]) => [fileOf(name), HEAD + body])) });
  return root;
}
async function runs(root: string, names: readonly string[], isolation: Isolation, timeoutMs = 20_000): Promise<readonly FileResult[]> {
  return (await invoke({ files: names.map(fileOf), isolation }, { root, reporter, timeoutMs, tracer: null, scratch: root })).results;
}

test('a file that runs alone: its tests are counted, and every way to end badly is red and says which', async (t) => {
  const root = repo(t), names = Object.keys(FILES).filter((n) => n !== 'hangs');
  const said = await mapBounded(names, 4, async (n): Promise<[string, unknown]> => {
    const [r] = await runs(root, [n], 'process');
    return [n, [r?.ok, r?.counts.pass, r?.counts.fail, r?.errors.join('; ').replaceAll(root, '').replace(/ \| .*/, '')]];
  });
  if (!ONE_NODE) {
    // Under --test node says less about how a file ended, and nothing at all when it ends itself halfway with exit 0.
    const green = said.filter(([, what]) => Array.isArray(what) && what[0] === true).map(([n]) => n);
    assert.deepEqual(green, ['green', 'ends-halfway']);
    return;
  }
  const EXITED = (code: number): string => `node exited ${String(code)} with no failing test event (a crash, a hang or a reporter error)`;
  const VACUOUS = 'no test registered, or none was done when the process ended: a vacuous green is red';
  assert.deepEqual(Object.fromEntries(said), {
    green: [true, 3, 0, ''],
    fails: [false, 1, 1, 'a: Expected values to be strictly equal:'],
    skips: [false, 1, 0, '1 skipped, 1 todo: not a clean green'],
    none: [false, 0, 0, VACUOUS],
    'ends-as-it-loads': [false, 0, 0, VACUOUS],
    'ends-halfway': [false, 1, 0, 'the process ended before all its tests were done'],
    'does-not-load': [false, 0, 0, `${EXITED(1)}; ${VACUOUS}`],
    'exit-code': [false, 1, 0, EXITED(3)],
    'throws-after': [false, 1, 0, 'file failed to load or exited: after all'],
    'throws-late': [false, 1, 0, EXITED(1)],
    'loses-a-promise': [false, 1, 0, EXITED(1)],
  });
});

test('a test that never ends is stopped at its limit, and the tests after it still run', async (t) => {
  const [r] = await runs(repo(t), ['hangs'], 'process', 400);
  assert.equal(r?.ok, false);
  assert.match(r.errors.join(), /test timed out after 400ms/);
  if (ONE_NODE) assert.deepEqual([r.counts.pass, r.counts.fail], [1, 1]);
});

test('files that share a process: one that ends it early turns all of them red', async (t) => {
  const both = await runs(repo(t), ['green', 'ends-halfway'], 'none');
  assert.deepEqual(both.map((r) => r.ok), [false, false]);
});

test('one node is started for a file, a program it leaves behind is ended, and no node:test context reaches it', async (t) => {
  const root = repo(t, { seen: "import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';\ntest('a', () => {\n"
    + "  const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); left.unref();\n"
    + "  writeFileSync('seen.json', JSON.stringify([process.ppid, left.pid, process.env['NODE_TEST_CONTEXT'] ?? null]));\n});" });
  assert.equal((await runs(root, ['seen'], 'process'))[0]?.ok, true);
  assert.equal(existsSync(join(root, 'seen.json')), true);
  const [starter, left, context] = JSON.parse(readFileSync(join(root, 'seen.json'), 'utf8')) as [number, number, string | null];
  assert.deepEqual([starter === process.pid, context === null], [ONE_NODE, ONE_NODE], 'where one node is enough, this process itself started the file');
  const gone = (): boolean => { try { process.kill(left, 0); return false; } catch { return true; } };
  for (let i = 0; i < 100 && !gone(); i++) await new Promise((r) => { setTimeout(r, 20); });
  assert.equal(gone(), true);
});
