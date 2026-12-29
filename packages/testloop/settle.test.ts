import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeTmp, put, ROOT } from '../../test-support/harness.ts';
import { parseEntry, readJson } from './parse.ts';
import { pool } from './plan.ts';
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

async function killedRun(t: TestContext): Promise<void> {
  const repo = makeTmp(t, 'killed'), out = makeTmp(t, 'signals');
  const [quick = '', slow = '', go = ''] = ['quick', 'slow', 'go'].map((name) => join(out, name));
  const stopped = join(out, 'stopped');
  put(repo, {
    'test/quick.test.ts': held(quick, slow), // the quick one ends once both run
    'test/slow.test.ts': held(slow, go, `process.once('exit', () => writeFileSync(${JSON.stringify(stopped)}, ''));`),
    // writeFileWhole creates a temporary sibling before rename. Seeing it alone proves nothing.
    '.out/test-cache/entries/.pending.json.000000000000.tmp': '',
  });
  const flags = ['--trace=off', '--concurrency=2', '--isolation=process', '--timeout-ms=60000']; // as run() above, so its passes are found
  // SIGKILL bypasses the runner's finally block. Keep its scratch under this test's cleanup hook.
  const child = spawn(process.execPath, [join(ROOT, 'bin/siso-test.ts'), '--repo', repo, ...flags], {
    stdio: 'ignore', env: { ...process.env, TMPDIR: out },
  });
  const gone = once(child, 'exit');
  const entries = join(repo, '.out/test-cache/entries');
  try {
    await until('the quick pass is saved while the slow file still runs', () => {
      assert.equal(child.exitCode ?? child.signalCode, null, 'runner exited before saving the quick pass');
      return existsSync(slow) && readdirSync(entries).some((name) =>
        name.endsWith('.json') && parseEntry(readJson(join(entries, name)))?.file === 'test/quick.test.ts');
    });
    assert.ok(child.kill('SIGKILL'));
    assert.deepEqual(await gone, [null, 'SIGKILL']);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await gone;
    writeFileSync(go, '');
  }
  // The isolated slow worker outlives the killed runner. Don't let the next run release it by accident.
  await until('the original slow worker exited', () => existsSync(stopped));
  assert.deepEqual(await run(repo), { 'test/quick.test.ts': 'cached', 'test/slow.test.ts': 'pass' });
}

test('a run that is killed keeps every pass it had already proved', async (t) => {
  await pool(Array.from({ length: 25 }), 3, () => killedRun(t));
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
