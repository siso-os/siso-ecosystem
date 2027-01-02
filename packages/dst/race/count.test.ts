// How the stopwatch's notes are read, on fixed numbers: no process starts here. count-runs.test.ts times real programs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readCost, sawAll, work } from './count.ts';

test('a Mac\'s stopwatch gives instructions, Linux only processor time, and one that says nothing is an error', () => {
  const said = ['0.05 real  0.04 user  0.01 sys', '47185920  maximum resident set size', '602100000  instructions retired'];
  const mac = readCost(said.map((l) => `        ${l}\n`).join(''), 52);
  assert.deepEqual([mac.instructions, Math.round(mac.cpuMs), mac.peakMb, mac.wallMs], [602_100_000, 50, 45, 52]);
  const linux = readCost('race-cost 0.052 real 0.041 user 0.012 sys\n', 53);
  assert.deepEqual([linux.instructions, Math.round(linux.cpuMs), linux.peakMb], [null, 53, null]);
  assert.deepEqual([work(mac, true), Math.round(work(mac, false)), Math.round(work(linux, true))], [602_100_000, 50, 53]);
  assert.throws(() => readCost('Killed', 1), /no processor time/);
});

test('a count that missed what the program started is not used', () => {
  const saw = (instructions: number | null, cpuMs: number): boolean => sawAll({ instructions, cpuMs, wallMs: cpuMs, peakMb: null });
  assert.deepEqual([saw(100_000_000, 9_700), saw(40_000_000_000, 9_700), saw(100_000, 20), saw(null, 20)], [false, true, true, false]);
});
