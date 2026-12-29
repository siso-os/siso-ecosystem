import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CALM, DEFAULT_SIM, SeededRng, SimulationClock, freshSeedBase, simulateMany, simulateSession } from './index.ts';

// Fresh seeds every run (FABLE-1 blind spot 4): a pinned base searches the same 10,000 points forever.
const BASE = freshSeedBase();
console.log(`dst.test: seed base ${BASE} (replay: BEDROCK_DST_SEED=${BASE})`);
// Cost is an op count, never wall time: 24 commands need >= 26 clock events per session (one transmit each plus
// cut and heal); measured mean is 49.0 over 4 bases x 10,000 sessions; 56 is the budget a retry storm breaks.
const MIN_OPS = 26;
const OPS_BUDGET = 56;
import { reduce } from './demo-session-core.ts';
import type { Reducer } from './demo-session-core.ts';

/** Planted bug: start-private forgets to take the other rooms off-air. */
const buggy: Reducer = (s, c) => {
  if (c.kind !== 'start-private') return reduce(s, c);
  const room = s.rooms.find((r) => r.id === c.room);
  if (room?.mode !== 'live' || s.seen.has(c.id)) return reduce(s, c);
  const rooms = s.rooms.map((r) => (r.id === c.room ? { ...r, mode: 'private' as const } : r));
  return { session: { ...s, rooms, seen: new Set(s.seen).add(c.id) }, outcome: 'applied', reason: 'start-private' };
};

describe('SeededRng', () => {
  it('is reproducible per seed and differs across seeds', () => {
    const a = new SeededRng(7);
    const b = new SeededRng(7);
    const c = new SeededRng(8);
    const seqA = Array.from({ length: 50 }, () => a.nextU32());
    assert.deepEqual(seqA, Array.from({ length: 50 }, () => b.nextU32()));
    assert.notDeepEqual(seqA, Array.from({ length: 50 }, () => c.nextU32()));
  });
  it('int stays in range and hits both ends', () => {
    const rng = new SeededRng(1);
    const seen = new Set<number>();
    for (let i = 0; i < 5000; i++) {
      const n = rng.int(-2, 2);
      assert.ok(n >= -2 && n <= 2);
      seen.add(n);
    }
    assert.equal(seen.size, 5);
  });
});

describe('SimulationClock', () => {
  it('runs events in (time, scheduling order) and never goes backwards', () => {
    const clock = new SimulationClock();
    const log: string[] = [];
    clock.schedule(30, () => log.push(`c@${clock.now()}`));
    clock.schedule(10, () => { log.push(`a@${clock.now()}`); clock.schedule(5, () => log.push(`a2@${clock.now()}`)); });
    clock.schedule(10, () => log.push(`b@${clock.now()}`));
    assert.equal(clock.runUntilIdle(100), 4);
    assert.deepEqual(log, ['a@10', 'b@10', 'a2@15', 'c@30']);
  });
  it('a runaway schedule hits the event bound instead of hanging', () => {
    const clock = new SimulationClock();
    const again = (): void => clock.schedule(1, again);
    again();
    assert.throws(() => clock.runUntilIdle(1000), /exceeded/);
  });
});

describe('deterministic simulation of the session core', () => {
  it('runs 10,000 chaotic fresh-seed sessions inside a deterministic op budget with zero invariant violations', () => {
    const batch = simulateMany(10_000, BASE);
    assert.deepEqual(batch.failingSeeds, [], `replay: BEDROCK_DST_SEED=${BASE}`);
    assert.ok(batch.applied > 10_000, `only ${batch.applied} commands applied`);
    assert.ok(batch.ops >= 10_000 * MIN_OPS, `only ${batch.ops} ops: sessions did not run`);
    assert.ok(batch.ops <= 10_000 * OPS_BUDGET, `${batch.ops} ops exceeds the budget ${10_000 * OPS_BUDGET}`);
    assert.equal(simulateMany(50, BASE).ops, simulateMany(50, BASE).ops, 'op count is deterministic per seed');
  });

  it('one seed reproduces the exact trace; the batch digest is pinned', () => {
    const a = simulateSession(424242);
    const b = simulateSession(424242);
    assert.equal(a.traceHash, b.traceHash);
    assert.deepEqual(a.final.rooms, b.final.rooms);
    assert.equal(simulateMany(200, 9).digest, simulateMany(200, 9).digest);
    assert.notEqual(simulateSession(1).traceHash, simulateSession(2).traceHash);
  });

  it('chaos really happens: duplicates are absorbed by idempotency', () => {
    const batch = Array.from({ length: 300 }, (_, i) => simulateSession(i));
    assert.ok(batch.some((r) => r.duplicates > 0), 'no duplicate delivery in 300 sessions');
    assert.ok(batch.every((r) => r.final.total >= 0));
  });

  it('a calm network applies every valid command in order', () => {
    const r = simulateSession(5, { ...DEFAULT_SIM, faults: CALM });
    assert.equal(r.duplicates, 0);
    assert.deepEqual(r.violations, []);
  });

  it('planted bug: a reducer that leaves other rooms live during private is caught', () => {
    const batch = simulateMany(2000, BASE, { ...DEFAULT_SIM, reducer: buggy });
    assert.ok(batch.failingSeeds.length > 0, 'the simulator missed a planted bug');
    const first = batch.failingSeeds[0] ?? -1;
    const replay = simulateSession(first, { ...DEFAULT_SIM, reducer: buggy });
    assert.ok(replay.violations.some((v) => v.broken.includes('private-excludes-live')));
  });
});

import { runChaosSweep, shrinkTrace, type ChaosWorld } from './index.ts';
import { performance } from 'node:perf_hooks';

type Ledger = { credit: bigint; debit: bigint; seen: Set<string> };
function post(ledger: Ledger, key: string, idempotent: boolean): void {
  if (idempotent && ledger.seen.has(key)) return;
  ledger.seen.add(key);
  ledger.credit += 25n;
  ledger.debit -= 25n;
}
const balanced = (ledger: Ledger): boolean =>
  ledger.credit + ledger.debit === 0n && ledger.credit === BigInt(ledger.seen.size) * 25n;

function webhookSweep(seeds: Iterable<bigint>, idempotent: boolean) {
  return runChaosSweep({
    seeds, faults: { drop: 0.15, duplicate: 0.45, reorder: 0.6, delayMs: 10 },
    step({ clock, net, record }: ChaosWorld<string>) {
      const ledger: Ledger = { credit: 0n, debit: 0n, seen: new Set() };
      const receive = (key: string) => {
        record(key);
        post(ledger, key, idempotent);
      };
      for (const key of ['invoice-a', 'invoice-b', 'invoice-c']) {
        net.send('provider', 'ledger', key, receive);
        clock.schedule(86_400_000, () => net.send('provider', 'ledger', key, receive));
      }
      return ledger;
    },
    invariant: balanced,
  });
}

it('10,000 seeded webhook histories preserve double entry and exactly one posting per delivered key', () => {
  const seeds = Array.from({ length: 10_000 }, (_, i) => BigInt(i));
  const start = performance.now();
  const report = webhookSweep(seeds, true);
  const elapsed = performance.now() - start;
  assert.equal(report.runs, 10_000);
  assert.deepEqual(report.failures, []);
  assert.ok(report.events > 90_000);
  assert.ok(elapsed < 20_000, `10,000 seeds took ${elapsed} ms`);
});

it('a planted duplicate posting replays from its 64-bit seed and shrinks to two matching webhooks', () => {
  const failure = webhookSweep([0n, 1n, 2n, 3n], false).failures.find(f => f.trace.length > 2);
  assert.ok(failure);
  assert.deepEqual(webhookSweep([failure.seed], false).failures, [failure]);
  const fails = (keys: readonly string[]) => {
    const ledger: Ledger = { credit: 0n, debit: 0n, seen: new Set() };
    for (const key of keys) post(ledger, key, false);
    return !balanced(ledger);
  };
  const minimal = shrinkTrace(failure.trace, fails);
  assert.equal(minimal.length, 2);
  assert.equal(minimal[0], minimal[1]);
  assert.ok(fails(minimal));
  assert.equal(fails(minimal.slice(1)), false);
});
