import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { warmPool } from './zygote-worker.ts';
import type { WarmPool } from './zygote-worker.ts';

const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
const clean = `${HEAD}test('clean', () => { assert.equal(1 + 1, 2); });\n`;
function setup(t: TestContext, files: Readonly<Record<string, string>>, timeoutMs = 20_000): { root: string; warm: WarmPool } {
  const root = mkdtempSync(join(tmpdir(), 'warm-pool-'));
  for (const [file, text] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) writeFileSync(join(root, file), text);
  const warm = warmPool({ root, size: 2, timeoutMs });
  t.after(() => { warm.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, warm };
}

test('files run in warm workers, each with a process of its own', async (t) => {
  const pid = `${HEAD}test('pid', () => { assert.fail('pid ' + process.pid); });\n`;
  const { warm } = setup(t, { 'a.test.ts': clean, 'b.test.ts': pid, 'c.test.ts': pid });
  await warm.ready();
  const r = await warm.runAll(['a.test.ts', 'b.test.ts', 'c.test.ts']);
  assert.deepEqual(r.map((x) => [x.file, x.ok, x.counts.pass, x.counts.fail]),
    [['a.test.ts', true, 1, 0], ['b.test.ts', false, 0, 1], ['c.test.ts', false, 0, 1]]);
  const pids = r.slice(1).map((x) => /pid (\d+)/.exec(x.errors.join())?.[1]);
  assert.ok(pids[0]);
  assert.notEqual(pids[0], pids[1]);
});
test('a worker that waited sees the file and its modules as they are now', async (t) => {
  const { root, warm } = setup(t, { 'm.ts': 'export const v = 1;\n',
    'a.test.ts': `${HEAD}import { v } from './m.ts';\ntest('v', () => { assert.equal(v, 2); });\n` });
  await warm.ready();
  assert.equal((await warm.run('a.test.ts')).ok, false);
  writeFileSync(join(root, 'm.ts'), 'export const v = 2;\n');
  assert.deepEqual((await warm.run('a.test.ts')).errors, []);
});
for (const [name, body, why] of [
  ['exits 0 early', "test('x', () => { process.exit(0); });", /ended before all its tests were done|no result reported/],
  ['crashes', "test('x', () => { process.kill(process.pid, 'SIGKILL'); });", /SIGKILL/],
  ['throws while loading', "throw new Error('broken file');", /broken file/],
  ['has no test', '', /no test registered|no result reported/],
  ['skips', "test.skip('x', () => {});", /1 skipped/],
  ['sets a failing exit code', "test('x', () => {}); process.exitCode = 3;", /exited 3/],
  ['throws in an exit hook', "test('x', () => {}); process.on('exit', () => { throw new Error('leak'); });", /exited 1[^]*leak/],
  ['throws after its tests', "test('x', () => {}); setTimeout(() => { throw new Error('late'); }, 20);", /outside a test: late/],
  ['leaves a rejection', "test('x', () => {}); void Promise.reject(new Error('stray'));", /outside a test: stray/],
  ['answers for the runner', "process.send?.({ id: '1', events: '' }); test('x', () => { assert.fail('real'); });", /real/],
] as const) {
  test(`a file that ${name} is red, and the next file runs`, async (t) => {
    const { warm } = setup(t, { 'bad.test.ts': `${HEAD}assert.ok(true);\n${body}\n`, 'good.test.ts': clean });
    const bad = await warm.run('bad.test.ts');
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join('\n'), why);
    assert.equal((await warm.run('good.test.ts')).ok, true);
  });
}
test('a file that blocks its thread is ended at the cap and the pool recovers', async (t) => {
  const { warm } = setup(t, { 'bad.test.ts': `${HEAD}test('spin', () => { for (;;) assert.ok(true); });\n`, 'good.test.ts': clean }, 500);
  const bad = await warm.run('bad.test.ts');
  assert.match(bad.errors.join(), /killed at the hard cap/);
  assert.equal((await warm.run('good.test.ts')).ok, true);
});
test('a closed pool takes no more files', async (t) => {
  const { warm } = setup(t, {});
  warm.close();
  await assert.rejects(warm.run('a.test.ts'), /closed/);
});
