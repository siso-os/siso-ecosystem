import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attribute, runSuite } from './index.ts';
import type { SuiteResult } from './index.ts';

/** Ways a test can be left out, each beside one that passes. */
const LEFT_OUT = {
  skipped: "test('b', { skip: 'planted' }, () => {});",
  pending: "test('b', { todo: 'planted' }, () => {});",
  suite: "describe('s', { skip: 'planted' }, () => { test('b', () => {}); });",
  pass: "test('b', () => {});",
  fail: "test('b', () => { throw new Error('planted'); });",
};
/** A repo where each of them stands in the file itself, in a test file it imports and in a helper it imports. */
function planted(): string {
  const root = mkdtempSync(join(tmpdir(), 'siso-attribute-')), head = "import { describe, test } from 'node:test';\nvoid describe;\n";
  mkdirSync(join(root, 't'));
  const put = (name: string, text: string): void => writeFileSync(join(root, 't', name), `${head}${text}\ntest('mine', () => {});\n`);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  put('plain.test.ts', '');
  for (const [k, text] of Object.entries(LEFT_OUT)) {
    put(`own-${k}.test.ts`, text);
    writeFileSync(join(root, 't', `helper-${k}.ts`), head + text);
    writeFileSync(join(root, 't', `other-${k}.test.ts`), head + text);
    put(`helper-${k}.test.ts`, `import './helper-${k}.ts';`);
    put(`imported-${k}.test.ts`, `import './other-${k}.test.ts';`);
  }
  return root;
}
const suite = (root: string, isolation: 'process' | 'none', files: readonly string[]): Promise<SuiteResult> =>
  runSuite({ root, mode: 'cold', changed: false, base: 'HEAD', concurrency: isolation === 'none' ? 1 : 4, // one slot: the files share one process
    timeoutMs: 20_000, isolation, trace: 'off', files: files.map((f) => `t/${f}.test.ts`) });
const verdicts = (r: SuiteResult): Record<string, string> =>
  Object.fromEntries(r.files.map((f) => [f.file.slice(2, -8), `${f.status} ${f.counts?.pass ?? 0}/${f.counts?.skip ?? 0}/${f.counts?.todo ?? 0}`]));

describe('a test left out is red wherever it is defined', () => {
  const root = planted();
  after(() => { rmSync(root, { recursive: true, force: true }); });
  test('run alone: in the file itself, in a test file it imports, in a helper; and what passes there counts', async () => {
    const r = await suite(root, 'process', ['own', 'imported', 'helper'].flatMap((w) => Object.keys(LEFT_OUT).map((k) => `${w}-${k}`)));
    const want = { skipped: 'fail 1/1/0', pending: 'fail 1/0/1', suite: 'fail 1/1/0', pass: 'pass 2/0/0', fail: 'fail 1/0/0' };
    assert.deepEqual(verdicts(r), Object.fromEntries(['own', 'imported', 'helper'].flatMap((w) => Object.entries(want).map(([k, v]) => [`${w}-${k}`, v]))));
  });
  test('in a shared process, where nobody can say whose it is, every file is red', async () => {
    const runs = await Promise.all(['imported-skipped', 'helper-pending', 'helper-suite', 'imported-pass'].map((f) => suite(root, 'none', [f, 'plain'])));
    assert.deepEqual(runs.map((r) => r.files.map((f) => f.status)), [['fail', 'fail'], ['fail', 'fail'], ['fail', 'fail'], ['pass', 'pass']]);
  });
});

test('the red names what was left out', () => {
  const event = (file: string, name: string, how: 'ran' | 'left out' | 'to do') =>
    ({ t: 'pass' as const, file: `/r/${file}`, name, nesting: 1, suite: false, ms: 1, skip: how === 'left out', todo: how === 'to do', msg: '' });
  const files = ['a.test.ts', 'b.test.ts'], greens = files.map((f) => event(f, 'x', 'ran'));
  const run = (...more: ReturnType<typeof event>[]) =>
    attribute({ files, isolation: 'none' }, '/r', [...greens, ...more], { code: 0, signal: null, timedOut: false }, 9).map((f) => f.errors);
  assert.deepEqual(run(), [[], []]);
  const both = 'unattributed failure: s: skipped, not a clean green; t: todo, not a clean green';
  assert.deepEqual(run(event('c.ts', 's', 'left out'), event('c.ts', 't', 'to do')), [[both], [both]]);
});

test("a file's stand-in test is no test, by whatever path Node was given the file and whether or not it says which file", () => {
  for (const name of ['a.test.ts', './a.test.ts', '/r/a.test.ts']) for (const file of ['', '/r/a.test.ts']) {
    const event = { t: 'pass' as const, file, name, nesting: 0, suite: false, ms: 1, skip: false, todo: false, msg: '' };
    const [r] = attribute({ files: ['a.test.ts'], isolation: 'none' }, '/r', [event], { code: 0, signal: null, timedOut: false }, 9);
    assert.deepEqual([r?.ok, r?.counts.pass, r?.errors], [false, 0, ['no test registered: a vacuous green is red']], `${name} in '${file}'`);
  }
});
