// A stopped run leaves nothing behind. The planted test here starts a process outside its own group, the way a browser test
// does, and then hangs: stopping the runner, or losing the program that started it, must end all of it and drop the copies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const RUNNER = join(resolve(fileURLToPath(import.meta.url), '../../../..'), 'packages/truth/bin/siso-ach-mutate.ts');
/** Starts a process in a group of its own and writes down its id, its own and that of the `node --test` above it. */
const LEAVES = `import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstatSync, renameSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { a } from './a.ts';
const leave = () => {
  const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', import.meta.dirname], { detached: true, stdio: 'ignore' });
  left.unref();
  writeFileSync(process.env.LEFT + '.part', [left.pid, process.pid, process.ppid].join(' '));
  renameSync(process.env.LEFT + '.part', process.env.LEFT);
};
`;
const HANGS = `${LEAVES}test('never ends', async () => { leave(); await new Promise((done) => { setInterval(done, 3_600_000 * a); }); });\n`;
const ENDS = `${LEAVES}test('ends', () => { leave(); assert.equal(lstatSync('.bedrock').isSymbolicLink(), true); assert.equal(a, 1); });\n`;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: string, ready: () => boolean, tries = 400): Promise<void> {
  for (let left = tries; !ready(); left--) { assert.ok(left > 0, `never happened: ${what}`); await pause(25); }
}

type Start = (args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
async function midRun(body: string, start: Start, end: (child: ChildProcess) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'siso-stop-test-')), repo = join(root, 'repo'), tmp = join(root, 'tmp'), left = join(root, 'left.pid');
  let child: ChildProcess | null = null, pids: readonly number[] = [];
  try {
    mkdirSync(join(repo, '.bedrock'), { recursive: true }); mkdirSync(tmp);
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'a.test.ts'), body);
    writeFileSync(join(root, 'inv.json'), JSON.stringify({ invariants: [{ id: 'I', statement: 'x' }] }));
    writeFileSync(join(root, 'mut.json'), JSON.stringify({ mutants: [
      { id: 'M', invariant: 'I', file: 'a.ts', search: 'a = 1', replace: 'a = 2', test: 'node --test a.test.ts' }] }));
    child = start([RUNNER, '--repo', repo, '--invariants', join(root, 'inv.json'), '--mutants', join(root, 'mut.json'), '--out', join(root, 'out.json'),
      '--no-cache', '--mode', 'clone', '--jobs', '1'], { ...process.env, TMPDIR: tmp, LEFT: left });
    await until('the planted test started its own process', () => existsSync(left), 2400);
    pids = readFileSync(left, 'utf8').split(' ').map(Number);
    assert.equal(pids.length, 3);
    await end(child);
    await until('the test, its runner and the process it left behind are gone', () => !pids.some(alive));
    await until('the copies are gone', () => !readdirSync(tmp).some((f) => f.startsWith('siso-ach-')));
  } finally {
    child?.kill('SIGKILL');
    for (const pid of pids) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
}

test('a runner told to stop ends the tests it started and what they left running', () =>
  midRun(HANGS, (args, env) => spawn(process.execPath, args, { env, stdio: 'ignore' }), async (child) => {
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    assert.equal(code, 143);
  }));

test('a runner whose starter was killed outright stops by itself', () =>
  midRun(HANGS, (args, env) => spawn(process.execPath,
    ['-e', 'require("node:child_process").spawnSync(process.execPath, process.argv.slice(1), { stdio: "ignore" })', ...args, '--with-parent'],
    { env, stdio: 'ignore' }), async (child) => {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }));

test('a run that ends by itself leaves no process either, and links the kit into its copies instead of copying it', () =>
  midRun(ENDS, (args, env) => spawn(process.execPath, args, { env, stdio: 'ignore' }), async (child) => {
    const code = child.exitCode ?? (await once(child, 'exit'))[0];
    assert.equal(code, 0, 'the one planted break was caught');
  }));
