import { invariant as requireThat } from '../contract/index.ts';
import { VACUOUS } from '../contract/contract.api.ts';
import { VClock } from './clock.ts';
import { ddmin } from './explore.ts';
import { Xoshiro256 } from './rng.ts';
import { VNet, type Faults } from './vnet.ts';

export interface ChaosWorld<E> {
  readonly seed: bigint;
  readonly clock: VClock;
  readonly rng: Xoshiro256;
  readonly net: VNet;
  readonly record: (event: E) => void;
}

export interface SweepOptions<S, E> {
  readonly seeds: Iterable<bigint>;
  readonly faults?: Faults;
  readonly maxEvents?: number;
  /** Initialize fresh state and enqueue events for this seed. */
  readonly step: (world: ChaosWorld<E>) => S;
  /** Checked at initialization and after each timer, including co-timed timers. */
  readonly invariant: (state: S, world: ChaosWorld<E>) => boolean;
}

export interface Failure<E> {
  readonly seed: bigint;
  readonly at: number;
  readonly trace: readonly E[];
}

export function runChaosSweep<S, E = unknown>(options: SweepOptions<S, E>) {
  const limit = options.maxEvents ?? 100_000;
  requireThat(Number.isSafeInteger(limit) && limit >= 0, 'invalid event budget');
  let runs = 0;
  let events = 0;
  const failures: Failure<E>[] = [];
  for (const seed of options.seeds) {
    runs++;
    const clock = new VClock();
    const rng = new Xoshiro256(seed);
    const net = new VNet(clock, rng, options.faults);
    const trace: E[] = [];
    const record = (event: E): void => { trace.push(structuredClone(event)); };
    const world = { seed, clock, rng, net, record };
    const state = options.step(world);
    for (let i = 0; i <= limit; i++) {
      if (!options.invariant(state, world)) {
        failures.push({ seed, at: clock.now(), trace });
        break;
      }
      if (!clock.pending) break;
      requireThat(i !== limit, 'event budget exhausted for seed ' + String(seed));
      clock.step();
      events++;
    }
  }
  if (runs === 0) throw new RangeError(`runChaosSweep got no seeds: ${VACUOUS}`);
  return { runs, events, failures };
}

/** First reduce by chunks. Then rule out shorter subsequences in original order.
 * Exact minimization is combinatorial. Use 'local' for a 1-minimal large trace. */
export function shrinkTrace<E>(events: readonly E[], fails: (candidate: readonly E[]) => boolean,
  mode: 'exact' | 'local' = 'exact'): readonly E[] {
  requireThat(fails(events), 'trace does not reproduce failure');
  if (fails([])) return [];
  const small = ddmin(events, fails);
  if (mode === 'local') return small;
  function search(start: number, left: number, prefix: E[]): E[] | undefined {
    if (left === 0) return fails(prefix) ? prefix : undefined;
    for (let i = start; i <= events.length - left; i++) {
      const found = search(i + 1, left - 1, prefix.concat(events.slice(i, i + 1)));
      if (found) return found;
    }
    return undefined;
  }
  for (let size = 1; size < small.length; size++) {
    const found = search(0, size, []);
    if (found) return found;
  }
  return small;
}
