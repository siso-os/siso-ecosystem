// A stopped run leaves nothing behind. The planted test here starts a process outside its own group, the way a browser test
// does, and then hangs: stopping the runner, or losing the program that started it, must end all of it and drop the copies.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test, { describe } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { markOwner, ownFolder, reapDeadRuns, reapNaming, runCmd, stopRunning } from '../lib/run.ts';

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

/** What a runner started is gone. It ends all of that before it ends itself, so once it has gone nobody is left to do it:
 *  what still lives then has only the moment a killed process takes to go, and not the whole wait. */
async function goneWith(runner: number, what: string, gone: () => boolean): Promise<void> {
  await until(`${what}, or the runner has ended`, () => gone() || !alive(runner));
  await until(what, gone, 80);
}
const runnerOf = (tmp: string): number => {
  const copy = readdirSync(tmp).find((f) => f.startsWith('siso-ach-')) ?? '';
  return Number(readdirSync(join(tmp, copy)).find((f) => f.startsWith('owner-'))?.slice('owner-'.length));
};

type Start = (args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
/** `end` stops it, or lets it end, and says which process was the runner. */
async function midRun(
  body: string, start: Start, end: (child: ChildProcess, tmp: string) => Promise<number | undefined>,
): Promise<void> {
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
    const runner = await end(child, tmp) ?? 0;
    assert.ok(runner > 1);
    await goneWith(runner, 'the test, its runner and the process it left behind are gone', () => !pids.some(alive));
    await goneWith(runner, 'the copies are gone', () => !readdirSync(tmp).some((f) => f.startsWith('siso-ach-')));
  } finally {
    child?.kill('SIGKILL');
    for (const pid of pids) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
}

// Each has a runner, a repo and a TMPDIR of its own and mostly waits, so they wait together.
describe('a real runner, stopped or left to end', { concurrency: true }, () => {
  test('a runner told to stop ends the tests it started and what they left running', () =>
    midRun(HANGS, (args, env) => spawn(process.execPath, args, { env, stdio: 'ignore' }), async (child) => {
      child.kill('SIGTERM');
      const [code] = await once(child, 'exit');
      assert.equal(code, 143);
      return child.pid;
    }));

  test('a runner whose starter was killed outright stops by itself', () =>
    midRun(HANGS, (args, env) => spawn(process.execPath,
      ['-e', 'const args = [...process.argv.slice(1), "--with-parent", String(process.pid)];'
        + 'require("node:child_process").spawnSync(process.execPath, args, { stdio: "ignore" })', ...args],
      { env, stdio: 'ignore' }), async (child, tmp) => {
      const runner = runnerOf(tmp);
      child.kill('SIGKILL');
      await once(child, 'exit');
      return runner;
    }));

  test('a runner killed outright leaves its copies to the next run, which ends what its tests left running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'siso-stop-test-')), repo = join(root, 'repo'), tmp = join(root, 'tmp'), left = join(root, 'left.pid');
    const args = [RUNNER, '--repo', repo, '--invariants', join(root, 'inv.json'), '--mutants', join(root, 'mut.json'), '--out', join(root, 'out.json'),
      '--no-cache', '--mode', 'clone', '--jobs', '1'];
    const copies = (): string[] => readdirSync(tmp).filter((f) => f.startsWith('siso-ach-'));
    let pids: readonly number[] = [];
    try {
      mkdirSync(join(repo, '.bedrock'), { recursive: true }); mkdirSync(tmp);
      writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
      // As a test that starts a database does: what it leaves names the copy, and the test itself ends later, when told.
      const more = "import test from 'node:test';\nimport { existsSync } from 'node:fs';\nimport { setTimeout as pause } from 'node:timers/promises';";
      writeFileSync(join(repo, 'a.test.ts'), `${LEAVES}test('ends late', async () => {
  leave();
  while (!existsSync(process.env.LEFT + '.end')) await pause(25);
  assert.equal(a, 1);
});\n`.replace("import test from 'node:test';", more));
      writeFileSync(join(root, 'inv.json'), JSON.stringify({ invariants: [{ id: 'I', statement: 'x' }] }));
      writeFileSync(join(root, 'mut.json'), JSON.stringify({ mutants: [
        { id: 'M', invariant: 'I', file: 'a.ts', search: 'a = 1', replace: 'a = 2', test: 'node --test a.test.ts' }] }));
      const killed = spawn(process.execPath, args, { env: { ...process.env, TMPDIR: tmp, LEFT: left }, stdio: 'ignore' });
      await until('the planted test started its own process', () => existsSync(left), 2400);
      pids = readFileSync(left, 'utf8').split(' ').map(Number);
      killed.kill('SIGKILL');
      await once(killed, 'exit');
      assert.equal(copies().length, 1, 'killed outright, it removed nothing');
      writeFileSync(`${left}.end`, '');
      await until('the test and the program that ran it ended by themselves', () => !pids.slice(1).some(alive));
      assert.ok(alive(pids[0] ?? 0), 'and ended nothing: what the test left still runs');
      writeFileSync(join(repo, 'a.test.ts'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { a } from './a.ts';\n"
        + "test('ends', () => { assert.equal(a, 1); });\n");
      assert.equal(spawnSync(process.execPath, args, { env: { ...process.env, TMPDIR: tmp }, stdio: 'ignore' }).status, 0);
      await until('what the dead run left running is gone', () => !pids.some(alive));
      assert.deepEqual(copies(), []);
    } finally {
      for (const pid of pids) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a run that ends by itself leaves no process either, and links the kit into its copies instead of copying it', () =>
    midRun(ENDS, (args, env) => spawn(process.execPath, args, { env, stdio: 'ignore' }), async (child) => {
      const code = child.exitCode ?? (await once(child, 'exit'))[0];
      assert.equal(code, 0, 'the one planted break was caught');
      return child.pid;
    }));
});

test('a copy whose run is alive, or that names no run, is never taken', () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-stop-test-'));
  try {
    for (const [name, owner] of [['siso-ach-aaaaaa', String(process.pid)], ['siso-ach-bbbbbb', null], ['siso-ach-cccccc', '2147483646'],
      ['siso-ach-dddddd', String(process.ppid)]] as const) {
      mkdirSync(join(root, name));
      if (owner !== null) writeFileSync(join(root, name, `owner-${owner}`), '');
    }
    assert.deepEqual(reapDeadRuns(root, (dir) => { rmSync(dir, { recursive: true }); }), ['siso-ach-cccccc']);
    assert.deepEqual(readdirSync(root).toSorted(), ['siso-ach-aaaaaa', 'siso-ach-bbbbbb', 'siso-ach-dddddd']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a run works at the first free path, never at one another run holds, and of two that find a dead one only the first takes it', () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-stop-test-')), dead = join(root, 'siso-ach-000000');
  try {
    mkdirSync(dead);
    writeFileSync(join(dead, 'owner-2147483646'), '');
    let late: string[] | undefined;
    // While the first removes the dead run's folder, a second looks too; once it is free, a living run moves in.
    assert.deepEqual(reapDeadRuns(root, (dir) => { late = reapDeadRuns(root, () => assert.fail('taken twice')); rmSync(dir, { recursive: true }); }),
      ['siso-ach-000000']);
    assert.deepEqual(late, []);
    assert.deepEqual([ownFolder(root), ownFolder(root)], [dead, join(root, 'siso-ach-000001')]);
    assert.deepEqual(reapDeadRuns(root, () => assert.fail('a living run')), []);
    rmSync(dead, { recursive: true });
    assert.equal(ownFolder(root), dead);
    // A program that names its own folder marks it the same way, and the next run clears it once that program is dead.
    const own = join(root, 'siso-ach-Ab12Cd');
    mkdirSync(own);
    markOwner(own);
    assert.deepEqual(readdirSync(own), [`owner-${process.pid}`]);
    assert.deepEqual(reapDeadRuns(root, () => assert.fail('a living run')), []);
    writeFileSync(join(own, 'owner-2147483646'), '');
    rmSync(join(own, `owner-${process.pid}`));
    assert.deepEqual(reapDeadRuns(root, (dir) => { rmSync(dir, { recursive: true }); }), ['siso-ach-Ab12Cd']);
    assert.throws(() => ownFolder(join(root, 'nowhere')), /ENOENT/);
    assert.throws(() => ownFolder(root, 1), /holds 1 runs already/, 'the only folder it may have is taken');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a runner whose starter had already gone when it woke starts nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-stop-test-')), out = join(root, 'out.json');
  try {
    writeFileSync(join(root, 'inv.json'), JSON.stringify({ invariants: [{ id: 'I', statement: 'x' }] }));
    const m = { id: 'M', invariant: 'I', file: 'a.ts', search: 'a', replace: 'b', test: 'node --test a.test.ts' };
    writeFileSync(join(root, 'mut.json'), JSON.stringify({ mutants: [m] }));
    const run = (parent: number): readonly [number | null, boolean] => {
      const r = spawnSync(process.execPath, [RUNNER, '--repo', root, '--invariants', join(root, 'inv.json'), '--mutants', join(root, 'mut.json'), '--out', out,
        '--no-cache', '--with-parent', String(parent)], { encoding: 'utf8', env: { ...process.env, TMPDIR: root } });
      return [r.status, existsSync(out)];
    };
    assert.deepEqual(run(1), [143, false]);
    assert.deepEqual(readdirSync(root).filter((f) => f.startsWith('siso-ach-')), []);
    assert.deepEqual(run(process.pid), [1, true], 'its own starter, still there: it runs to its verdict');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a break aimed at a folder the copies share, or out of the repo, is refused: writing it would change the live file', () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-stop-test-')), repo = join(root, 'repo'), out = join(root, 'out.json'), body = 'export const a = 1;\n';
  try {
    const live = ['node_modules/x/a.ts', '.bedrock/a.ts', '.siso-kit/a.ts', 'far/a.ts'].map((f) => join(repo, f));
    for (const f of [...live.slice(0, 3), join(root, 'far/a.ts'), join(repo, 'src/a.ts')]) {
      mkdirSync(join(f, '..'), { recursive: true });
      writeFileSync(f, body);
    }
    symlinkSync(join(root, 'far'), join(repo, 'far'));
    writeFileSync(join(repo, 'a.test.ts'),
      "import test from 'node:test';\nimport { a } from './src/a.ts';\ntest('a', () => { if (a !== 1) throw new Error('a'); });\n");
    writeFileSync(join(root, 'inv.json'), JSON.stringify({ invariants: [{ id: 'I', statement: 'x' }] }));
    writeFileSync(join(root, 'mut.json'), JSON.stringify({ mutants: [...live, join(repo, 'src/a.ts')].map((f, i) => (
      { id: `M${String(i)}`, invariant: 'I', file: relative(repo, f), search: 'a = 1', replace: 'a = 2', test: 'node --test a.test.ts' })) }));
    spawnSync(process.execPath, [RUNNER, '--repo', repo, '--invariants', join(root, 'inv.json'), '--mutants', join(root, 'mut.json'),
      '--out', out, '--no-cache'],
      { env: { ...process.env, TMPDIR: root } });
    const rows = (JSON.parse(readFileSync(out, 'utf8')) as { mutants: { status: string; reason: string }[] }).mutants;
    assert.deepEqual(rows.map((r) => r.status), ['REJECTED', 'REJECTED', 'REJECTED', 'REJECTED', 'KILLED']);
    assert.match(rows[1]?.reason ?? '', /\.bedrock\/a\.ts is not this repo's own/);
    assert.deepEqual(live.map((f) => readFileSync(f, 'utf8')), live.map(() => body));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('what is reaped is named by one run alone, and the process that asks is never its own target', async () => {
  const own = `siso-reap-${process.pid.toString(36)}${Date.now().toString(36)}`, name = `/no/a+b/${own}`, wait = 'setInterval(() => {}, 1000)';
  const left = spawn(process.execPath, ['-e', wait, name], { detached: true, stdio: 'ignore' });
  // Another run's folder may have the same last name: under another TMPDIR, inside this one's copy, or at a path this one's is the end of.
  const others = [own, `/no/other/${own}`, `/more${name}/t/x.ts`, `${name}2/t`, `/no/aab/${own}`]
    .map((path) => spawn(process.execPath, ['-e', wait, path], { detached: true, stdio: 'ignore' }));
  const inside = `${name}/t-1/${own}`, below = spawn(process.execPath, ['-e', wait, `file://${inside}/x.ts`], { detached: true, stdio: 'ignore' });
  try {
    const gone = once(left, 'exit'), belowGone = once(below, 'exit');
    for (const p of [left, below, ...others]) assert.ok(p.pid, 'it runs: spawn returns once the program has replaced the fork');
    assert.equal(reapNaming(inside), 1, 'a run inside this one\'s folder ends what is its own, and nothing of the run around it');
    await belowGone;
    assert.equal(reapNaming(name), 1);
    await gone;
    assert.deepEqual([reapNaming(name), others.map((p) => [p.exitCode, p.signalCode])], [0, others.map(() => [null, null])]);
    // Its own command line holds the name here, as a runner's may; it must live to print what it found.
    const run = join(resolve(fileURLToPath(import.meta.url), '../../lib'), 'run.ts');
    const asks = `import { reapNaming } from ${JSON.stringify(run)}; reapNaming(process.argv[1]);`;
    assert.deepEqual(await once(spawn(process.execPath, ['--input-type=module', '-e', asks, name]), 'exit'), [0, null]);
    // And so may the command line of the program that started it.
    const above = spawn('/bin/sh', ['-c', '"$0" --input-type=module -e "$1" "$2"; exit 7', process.execPath, asks, name]);
    assert.deepEqual(await once(above, 'exit'), [7, null]);
    // Refused by its shape alone. Each of these matches no process, so the day the refusal breaks this test still ends nobody's work.
    for (const pattern of [own, `${name}.`, `${name}|`, `x${name}`, `${name} `]) assert.throws(() => reapNaming(pattern), /not a folder one run made/);
  } finally { for (const p of [left, below, ...others]) p.kill('SIGKILL'); }
});

test('a command that ended is not signalled again, for its number may be another program by then; what it left running is ended', async (t) => {
  const kills = t.mock.method(process, 'kill');
  assert.equal((await runCmd('node -e 0')).status, 0);
  stopRunning();
  assert.deepEqual(kills.mock.calls.map((c) => c.arguments[1]), [0], 'only asked whether anything is left');
  const { status, out } = await runCmd('sleep 60 >/dev/null 2>&1 & echo $!');
  const left = Number(out);
  assert.deepEqual([status, left > 1], [0, true]);
  await until('what it left running is gone', () => !alive(left));
});

test('stopping ends the commands that are running, and no other', async () => {
  const run = runCmd(`node -e "setInterval(() => {}, 1000)"`);
  await pause(0);
  stopRunning();
  const { signal, timedOut } = await run;
  assert.deepEqual([signal, timedOut], ['SIGKILL', false]);
});
