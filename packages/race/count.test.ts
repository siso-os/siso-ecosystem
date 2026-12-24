// The stopwatch must not change what it times.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { count } from './index.ts';
import { readCost, sawAll, work } from './count.ts';

test('the stopwatch leaves no trace in the program it times, and one that never ends is ended', async () => {
  const open = 'for i in 3 4 5 6 7 8 9; do if { true >&$i; } 2>/dev/null; then echo "$i is open"; fi; done; printf "no newline" >&2; exit 7';
  const cwd = tmpdir(), [seen, slow] = await Promise.all([count(['/bin/sh', '-c', open], { cwd }), count(['sleep', '60'], { cwd, limitMs: 100 })]);
  assert.deepEqual([seen.code, seen.stdout, seen.stderr], [7, '', 'no newline']);
  assert.ok(seen.cost.wallMs > 0 && (process.platform !== 'darwin' || (seen.cost.instructions ?? 0) > 0));
  assert.equal(slow.code, null);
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
