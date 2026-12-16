import assert from 'node:assert/strict';
import test from 'node:test';
import { VClock } from './clock.ts';
import { Xoshiro256 } from './rng.ts';
import { VNet } from './vnet.ts';
import { runChaosSweep, shrinkTrace, type ChaosWorld } from './runner.ts';

test('clock leaps over years, keeping FIFO even for nested immediate timers', () => {
  const clock = new VClock();
  const times: number[] = [];
  const year = 365 * 86400000;
  clock.schedule(year, () => {
    times.push(clock.now());
    clock.schedule(0, () => times.push(3));
  });
  clock.schedule(year, () => times.push(2));
  clock.schedule(1, () => times.push(clock.now()));
  assert.equal(clock.runUntilIdle(4), 4);
  assert.deepEqual(times, [1, year, 2, 3]);
  assert.equal(clock.step(), false);
  assert.throws(() => clock.schedule(Number.MAX_SAFE_INTEGER, () => {}), /overflow/);
});

test('SplitMix64 and xoshiro256** match the 64-bit reference stream, including wraparound', () => {
  const rng = new Xoshiro256(0n);
  assert.deepEqual(Array.from({ length: 6 }, () => rng.nextU64()), [
    11091344671253066420n, 13793997310169335082n, 1900383378846508768n,
    7684712102626143532n, 13521403990117723737n, 18442103541295991498n,
  ]);
  assert.equal(new Xoshiro256(0xffffffffffffffffn).nextU64(), 10328197420357168392n);
  assert.equal(new Xoshiro256(1n).float(), Number(12966619160104079557n >> 11n) / 2 ** 53);
  assert.equal(rng.chance(0), false);
  assert.equal(rng.chance(1), true);
  assert.equal(new Xoshiro256(0n).chance(new Xoshiro256(0n).float()), false);
  for (const seed of [-1n, 1n << 64n]) assert.throws(() => new Xoshiro256(seed), /seed/);
  for (const p of [-0.1, 1.1, NaN]) assert.throws(() => rng.chance(p), /probability/);
});

test('directional partition at send or delivery, healing, drops, and snapshot isolation', () => {
  const clock = new VClock();
  const rng = new Xoshiro256(0n);
  const net = new VNet(clock, rng);
  const received: string[] = [];
  const deliver = (value: string) => received.push(value);
  net.send('a', 'b', 'in-flight', deliver);
  net.partition('a', 'b');
  net.send('a', 'b', 'cut', deliver);
  net.send('b', 'a', 'reverse', deliver);
  net.send('a', 'c', 'unaffected', deliver);
  new VNet(clock, rng, { drop: 1 }).send('a', 'b', 'dropped', deliver);
  assert.equal(clock.runUntilIdle(3), 3);
  net.partition('a', 'b', false);
  net.send('a', 'b', 'healed', deliver);
  const message = { text: 'original' };
  new VNet(clock, rng, { duplicate: 1, delayMs: 7 }).send('a', 'b', message, copy => {
    received.push(copy.text);
    copy.text = 'changed';
  });
  message.text = 'later';
  assert.equal(clock.runUntilIdle(3), 3);
  assert.deepEqual(received, ['reverse', 'unaffected', 'healed', 'original', 'original']);
  assert.equal(clock.now(), 7);
  for (const faults of [{ delayMs: -1 }, { delayMs: 0.5 }, { duplicate: 2 }, { drop: -1 }, { reorder: NaN }]) {
    assert.throws(() => new VNet(clock, rng, faults), /invalid/);
  }
});

test('seeded reordering delays the first packet independently', () => {
  const clock = new VClock();
  const net = new VNet(clock, new Xoshiro256(0n), { reorder: 0.25, delayMs: 9 });
  const log: number[][] = [];
  for (const n of [1, 2]) net.send('a', 'b', n, x => log.push([x, clock.now()]));
  clock.runUntilIdle(2);
  assert.deepEqual(log, [[2, 9], [1, 14]]);
});

test('sweep reports the first broken tick per seed, even if the next tick would repair it', () => {
  const step = ({ clock, record, seed }: ChaosWorld<number>) => {
    const state = { n: 0 };
    clock.schedule(3, () => { state.n = Number(seed); record(state.n); });
    clock.schedule(3, () => { state.n = 0; });
    return state;
  };
  const invariant = (state: { n: number }) => state.n === 0;
  const options = { seeds: [0n, 1n, 2n], step, invariant, maxEvents: 2 };
  assert.deepEqual(runChaosSweep(options), { runs: 3, events: 4,
    failures: [{ seed: 1n, at: 3, trace: [1] }, { seed: 2n, at: 3, trace: [2] }] });
  assert.throws(() => runChaosSweep({ ...options, maxEvents: 1 }), /exhausted for seed 0/);
  for (const maxEvents of [-1, 0.5]) assert.throws(() => runChaosSweep({ ...options, maxEvents }), /budget/);
  assert.deepEqual(runChaosSweep({ seeds: [0n], step: () => 3, invariant: () => false, maxEvents: 0 }),
    { runs: 1, events: 0, failures: [{ seed: 0n, at: 0, trace: [] }] });
});

test('exact shrinking can escape a larger local minimum, preserving event order', () => {
  const fails = (xs: readonly number[]) => xs.join('').includes('123') || xs.join('').includes('45');
  const trace = [4, 5, 0, 1, 2, 3];
  assert.deepEqual(shrinkTrace(trace, fails, 'local'), [1, 2, 3]);
  assert.deepEqual(shrinkTrace(trace, fails), [4, 5]);
  assert.deepEqual(shrinkTrace([1, 2, 3], fails), [1, 2, 3]);
  assert.deepEqual(shrinkTrace([1], () => true), []);
  assert.throws(() => shrinkTrace([1], fails), /does not reproduce/);
});

test('sweep passes faults through and stops at the event budget even with a queued duplicate', () => {
  const step = ({ net }: ChaosWorld<string>) => {
    const state: string[] = [];
    net.send('provider', 'ledger', 'event', key => state.push(key));
    return state;
  };
  const options = { seeds: [0n], step, invariant: () => true, maxEvents: 1 };
  assert.equal(runChaosSweep({ ...options, faults: { drop: 1 } }).events, 0);
  assert.throws(() => runChaosSweep({ ...options, faults: { duplicate: 1 } }), /exhausted/);
});

test('the shortest witness can start late, span gaps and include the final event', () => {
  const trace = [0, 1, 2, 3, 4, 5, 6, 7];
  const fails = (xs: readonly number[]) => xs.join('') === '456' || xs.join('') === '17' ||
    xs.join('').includes('456') || (xs.includes(1) && xs.includes(7));
  assert.deepEqual(shrinkTrace(trace, fails), [1, 7]);
});
