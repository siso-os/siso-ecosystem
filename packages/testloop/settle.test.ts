import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeTmp, put, ROOT } from '../../test-support/harness.ts';
import { runSuite } from './suite.ts';

const run = async (root: string): Promise<Record<string, string>> => {
  const { files } = await runSuite({
    root, mode: 'cached', changed: false, base: 'HEAD', concurrency: 2, timeoutMs: 60_000, isolation: 'process', trace: 'off',
  });
  return Object.fromEntries(files.map((f) => [f.file, f.status]));
};
async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 1500 && !done(); i++) await sleep(20);
  assert.ok(done(), `never happened: ${what}`);
}
/** A test that says it began, then holds until told to go on, or until this test's folder is gone. */
const held = (began: string, go: string, first = ''): string => `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
test('held', async () => {
  ${first}
  writeFileSync(${JSON.stringify(began)}, '');
  while (existsSync(${JSON.stringify(began)}) && !existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20));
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

test('a file edited while its first run was going is not green for the new bytes', async (t) => {
  const repo = makeTmp(t, 'edited'), out = makeTmp(t, 'signals'), began = join(out, 'began'), go = join(out, 'go');
  put(repo, { 'data.txt': 'one', 'test/reads.test.ts': held(began, go, "if (readFileSync('data.txt', 'utf8') !== 'one') throw Error('not one');") });
  const first = run(repo);
  await until('the test has read the file', () => existsSync(began));
  put(repo, { 'data.txt': 'two' });
  writeFileSync(go, '');
  assert.deepEqual(await first, { 'test/reads.test.ts': 'pass' });
  assert.deepEqual(await run(repo), { 'test/reads.test.ts': 'fail' });
});
