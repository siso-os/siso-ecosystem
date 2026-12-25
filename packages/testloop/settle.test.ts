import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeTmp, put, ROOT } from '../../test-support/harness.ts';
import { runSuite, sharesProcess } from './suite.ts';

const run = async (root: string): Promise<Record<string, string>> => {
  const { files } = await runSuite({
    root, mode: 'cached', changed: false, base: 'HEAD', concurrency: 2, timeoutMs: 60_000, isolation: 'process', trace: 'off',
  });
  return Object.fromEntries(files.map((f) => [f.file, f.status]));
};
async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 600 && !done(); i++) await sleep(20);
  assert.ok(done(), `never happened: ${what}`);
}
/** A test that says it began, then holds until told to go on, or until this test's folder is gone. */
const held = (began: string, go: string, first = '', last = ''): string => `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
test('held', async () => {
  ${first}
  writeFileSync(${JSON.stringify(began)}, '');
  while (existsSync(${JSON.stringify(began)}) && !existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20));
  ${last}
});`;

test('a run that is killed keeps every pass it had already proved', async (t) => {
  const repo = makeTmp(t, 'killed'), out = makeTmp(t, 'signals');
  const [quick = '', slow = '', go = ''] = ['quick', 'slow', 'go'].map((name) => join(out, name));
  put(repo, { 'test/quick.test.ts': held(quick, slow), 'test/slow.test.ts': held(slow, go) }); // the quick one ends once both run
  const flags = ['--trace=off', '--concurrency=2', '--isolation=process', '--timeout-ms=60000']; // as run() above, so its passes are found
  const child = spawn(process.execPath, [join(ROOT, 'bin/siso-test.ts'), '--repo', repo, ...flags], { stdio: 'ignore' });
  const gone = once(child, 'exit');
  t.after(() => { child.kill('SIGKILL'); });
  const entries = join(repo, '.out/test-cache/entries');
  await until('the quick pass is saved while the slow file still runs', () => existsSync(slow) && readdirSync(entries).length === 1);
  child.kill('SIGKILL');
  await gone;
  writeFileSync(go, '');
  assert.deepEqual(await run(repo), { 'test/quick.test.ts': 'cached', 'test/slow.test.ts': 'pass' });
});

const READS_ONE = "if (readFileSync('data.txt', 'utf8') !== 'one') throw Error('not one');";
/** Runs a test of data.txt that is edited once the run has begun, and says what the next run makes of `later`. */
async function editedMidRun(t: TestContext, source: (began: string, go: string) => string, was: string, now: string, later: string): Promise<void> {
  const repo = makeTmp(t, 'edited'), out = makeTmp(t, 'signals'), began = join(out, 'began'), go = join(out, 'go');
  put(repo, { 'data.txt': was, 'test/reads.test.ts': source(began, go) });
  const first = run(repo);
  await until('the test has begun', () => existsSync(began));
  put(repo, { 'data.txt': now });
  writeFileSync(go, '');
  assert.deepEqual(await first, { 'test/reads.test.ts': 'pass' });
  put(repo, { 'data.txt': later });
  assert.deepEqual(await run(repo), { 'test/reads.test.ts': 'fail' });
}
test('a file broken during a run is not green: the test had read it before', async (t) => {
  await editedMidRun(t, (began, go) => held(began, go, READS_ONE), 'one', 'two', 'two');
});
test('a file mended during a run and broken again after is not green: the test read the mended one', async (t) => {
  await editedMidRun(t, (began, go) => held(began, go, '', READS_ONE), 'two', 'one', 'two');
});

test('a traced file shares a process only when it may and reads nothing; an untraced one always does', () => {
  assert.equal(sharesProcess('none', null, true), true);
  assert.equal(sharesProcess('process', null, true), false);
  assert.equal(sharesProcess('none', 'src/a.ts:1 reads', true), false);
  assert.equal(sharesProcess('process', 'src/a.ts:1 reads', false), true);
});
