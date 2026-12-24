// The stopwatch must not change what it times.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { count } from './index.ts';
import { endGroup, readCost, sawAll, work } from './count.ts';

const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };

test('the stopwatch leaves no trace in the program it times, and its seconds are its own', async () => {
  const open = 'for i in 3 4 5 6 7 8 9; do if { true >&$i; } 2>/dev/null; then echo "$i is open"; fi; done; printf "no newline" >&2; exit 7';
  const from = performance.now(), seen = await count(['/bin/sh', '-c', open], { cwd: tmpdir() });
  assert.deepEqual([seen.code, seen.stdout, seen.stderr], [7, '', 'no newline']);
  assert.ok(seen.cost.wallMs > 0 && seen.cost.wallMs <= performance.now() - from, 'its own seconds, not the clock\'s');
  assert.ok( (process.platform !== 'darwin' || (seen.cost.instructions ?? 0) > 0));
});

test('a run past its limit is ended with all that it started, and has no exit code', async () => {
  // One waits for its helper. The other says it is done while its helper still runs and holds its output open.
  const late = (sh: string): ReturnType<typeof count> => count(['sh', '-c', sh], { cwd: tmpdir(), limitMs: 3000 });
  for (const r of await Promise.all([late('sleep 20 & echo $!; wait'), late('sleep 20 & echo $!')])) {
    assert.ok(r.code === null && r.cost.wallMs < 15_000, JSON.stringify(r));
    const helper = Number(r.stdout);
    assert.ok(helper > 0);
    for (let i = 0; i < 100 && alive(helper); i++) await wait(20);
    assert.equal(alive(helper), false, 'its helper is gone too');
  }
});

test('ending what has already ended is no error', async () => {
  const child = spawn('true', { detached: true, stdio: 'ignore' });
  await once(child, 'exit');
  assert.doesNotThrow(() => { endGroup(child.pid, 'SIGKILL'); });
});

test('a Mac\'s stopwatch gives instructions, Linux only processor time, and one that says nothing is an error', () => {
  const said = ['0.05 real  0.04 user  0.01 sys', '47185920  maximum resident set size', '602100000  instructions retired'];
  const mac = readCost(said.map((l) => `        ${l}\n`).join(''), 52);
  assert.deepEqual([mac.instructions, Math.round(mac.cpuMs), mac.peakMb, mac.wallMs], [602_100_000, 50, 45, 52]);
  const linux = readCost('race-cost 0.052 real 0.041 user 0.012 sys\n', 53);
  assert.deepEqual([linux.instructions, Math.round(linux.cpuMs), linux.peakMb], [null, 53, null]);
  assert.deepEqual([work(mac, true), Math.round(work(mac, false)), Math.round(work(linux, true))], [602_100_000, 50, 53]);
  assert.throws(() => readCost('Killed', 1), /no processor time/);
});

test('work done in a program it starts is not hidden from the race', async () => {
  // On fixed numbers too: a machine that counts no instructions cannot show this rule at work.
  const saw = (instructions: number | null, cpuMs: number): boolean => sawAll({ instructions, cpuMs, wallMs: cpuMs, peakMb: null });
  assert.deepEqual([saw(100_000_000, 9_700), saw(40_000_000_000, 9_700), saw(100_000, 20), saw(null, 20)], [false, true, true, false]);
  const busy = `node -e "for (let n = 0; n < 5e8; n++);"`, cwd = tmpdir();
  const [own, helper] = await Promise.all([count(['sh', '-c', `exec ${busy}`], { cwd }), count(['sh', '-c', `${busy}; true`], { cwd })]);
  assert.ok(own.cost.cpuMs > 50 && helper.cost.cpuMs > 50, 'processor time has both');
  assert.deepEqual([sawAll(own.cost), sawAll(helper.cost)], [process.platform === 'darwin', false]);
});
