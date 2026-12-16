import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CALM, CHAOS, SeededRng, SimulatedNetwork, SimulationClock } from './index.ts';

const runOnce = () => {
  const clock = new SimulationClock();
  const net = new SimulatedNetwork<number>(clock, new SeededRng(3), CHAOS);
  const got: string[] = [];
  for (let i = 0; i < 500; i++) net.send('srv', i, (d) => got.push(`${d.kind}:${d.message}`));
  clock.runUntilIdle(2000);
  return { got, stats: { ...net.stats } };
};

describe('SimulatedNetwork', () => {
  it('a calm network delivers everything once, in order', () => {
    const clock = new SimulationClock();
    const net = new SimulatedNetwork<number>(clock, new SeededRng(1), CALM);
    const got: number[] = [];
    for (let i = 0; i < 20; i++) net.send('srv', i, (d) => got.push(d.message));
    clock.runUntilIdle(100);
    assert.deepEqual(got, Array.from({ length: 20 }, (_, i) => i));
  });
  it('chaos drops, duplicates, rate-limits and reorders, all bounded and reproducible', () => {
    const a = runOnce();
    assert.deepEqual(a, runOnce());
    assert.ok(a.stats.dropped > 0 && a.stats.duplicated > 0 && a.stats.rateLimited > 0);
    const delivered = a.got.filter((g) => g.startsWith('delivered')).map((g) => Number(g.split(':')[1]));
    assert.notDeepEqual(delivered, [...delivered].toSorted((x, y) => x - y));
  });
  it('a partition loses messages until healed', () => {
    const clock = new SimulationClock();
    const net = new SimulatedNetwork<string>(clock, new SeededRng(1), CALM);
    const got: string[] = [];
    net.setPartition('srv', true);
    net.send('srv', 'lost', (d) => got.push(d.message));
    net.setPartition('srv', false);
    net.send('srv', 'kept', (d) => got.push(d.message));
    clock.runUntilIdle(10);
    assert.deepEqual(got, ['kept']);
    assert.equal(net.stats.partitioned, 1);
  });
});
