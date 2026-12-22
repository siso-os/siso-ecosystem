import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseJson } from '../contract/contract.api.ts';
import { makeTmp, put, ROOT, runTs } from '../../test-support/harness.ts';

const ARGS = ['--trace=off', '--concurrency=2', '--json'];
const start = (repo: string): ChildProcess =>
  spawn(process.execPath, [join(ROOT, 'bin/siso-test.ts'), '--repo', repo, ...ARGS], { stdio: 'ignore' });
function again(repo: string): Record<string, string> {
  const r = runTs('bin/siso-test.ts', ['--repo', repo, ...ARGS]);
  const { files } = parseJson(r.stdout) as { files: { file: string; status: string }[] };
  return Object.fromEntries(files.map((f) => [f.file, f.status]));
}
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
  const repo = makeTmp(t, 'killed'), out = makeTmp(t, 'signals'), began = join(out, 'began'), go = join(out, 'go');
  put(repo, { 'test/quick.test.ts': "import { test } from 'node:test'; test('green', () => {});", 'test/slow.test.ts': held(began, go) });
  const entries = join(repo, '.out/test-cache/entries');
  const run = start(repo), gone = once(run, 'exit');
  t.after(() => { run.kill('SIGKILL'); });
  await until('the quick pass is saved while the slow file still runs', () => existsSync(began) && readdirSync(entries).length === 1);
  run.kill('SIGKILL');
  await gone;
  writeFileSync(go, '');
  assert.deepEqual(again(repo), { 'test/quick.test.ts': 'cached', 'test/slow.test.ts': 'pass' });
});

test('a file edited while its first run was going is not green for the new bytes', async (t) => {
  const repo = makeTmp(t, 'edited'), out = makeTmp(t, 'signals'), began = join(out, 'began'), go = join(out, 'go');
  const reads = "if (readFileSync('data.txt', 'utf8') !== 'one') throw Error('not one');";
  put(repo, { 'data.txt': 'one', 'test/reads.test.ts': held(began, go, reads) });
  const run = start(repo), gone = once(run, 'exit');
  t.after(() => { run.kill('SIGKILL'); });
  await until('the test has read the file', () => existsSync(began));
  put(repo, { 'data.txt': 'two' });
  writeFileSync(go, '');
  assert.deepEqual(await gone, [0, null]);
  assert.deepEqual(again(repo), { 'test/reads.test.ts': 'fail' });
  put(repo, { 'data.txt': 'one' });
  assert.deepEqual(again(repo), { 'test/reads.test.ts': 'pass' });
});
