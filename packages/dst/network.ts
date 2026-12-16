// SimulatedNetwork: deterministic, bounded chaos on top of SimulationClock.
import { invariant } from '../contract/index.ts';
import type { SimulationClock } from './clock.ts';
import type { SeededRng } from './rng.ts';

export type NetworkFaults = {
  /** Probability a message is lost. */
  readonly dropRate: number;
  /** Probability the receiver answers 429 and the message is not applied. */
  readonly rateLimitRate: number;
  /** Probability a message is delivered twice. */
  readonly duplicateRate: number;
  /** Delivery delay range in logical ms; a wide range reorders messages. */
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
};

export const CALM: NetworkFaults = { dropRate: 0, rateLimitRate: 0, duplicateRate: 0, minDelayMs: 1, maxDelayMs: 1 };
export const CHAOS: NetworkFaults = { dropRate: 0.05, rateLimitRate: 0.05, duplicateRate: 0.05, minDelayMs: 1, maxDelayMs: 250 };

export type Delivery<M> =
  | { readonly kind: 'delivered'; readonly message: M }
  | { readonly kind: 'rate-limited'; readonly message: M };

export type NetworkStats = { sent: number; delivered: number; dropped: number; rateLimited: number; duplicated: number; partitioned: number };

export class SimulatedNetwork<M> {
  readonly stats: NetworkStats = { sent: 0, delivered: 0, dropped: 0, rateLimited: 0, duplicated: 0, partitioned: 0 };
  readonly #partitioned = new Set<string>();
  readonly clock: SimulationClock;
  readonly rng: SeededRng;
  readonly faults: NetworkFaults;

  constructor(clock: SimulationClock, rng: SeededRng, faults: NetworkFaults) {
    this.clock = clock;
    this.rng = rng;
    this.faults = faults;
    invariant(faults.minDelayMs >= 0 && faults.minDelayMs <= faults.maxDelayMs, 'network: delay range');
    for (const p of [faults.dropRate, faults.rateLimitRate, faults.duplicateRate]) invariant(p >= 0 && p <= 1, 'network: rates in [0, 1]');
  }

  /** Cuts or heals the link to `node`; messages to a cut node are lost. */
  setPartition(node: string, cut: boolean): void {
    if (cut) this.#partitioned.add(node);
    else this.#partitioned.delete(node);
  }

  send(to: string, message: M, deliver: (d: Delivery<M>) => void): void {
    this.stats.sent++;
    if (this.#partitioned.has(to)) { this.stats.partitioned++; return; }
    if (this.rng.chance(this.faults.dropRate)) { this.stats.dropped++; return; }
    const copies = this.rng.chance(this.faults.duplicateRate) ? 2 : 1;
    if (copies === 2) this.stats.duplicated++;
    for (let c = 0; c < copies; c++) {
      const delay = this.rng.int(this.faults.minDelayMs, this.faults.maxDelayMs);
      const limited = this.rng.chance(this.faults.rateLimitRate);
      this.clock.schedule(delay, () => {
        if (this.#partitioned.has(to)) { this.stats.partitioned++; return; }
        if (limited) { this.stats.rateLimited++; deliver({ kind: 'rate-limited', message }); return; }
        this.stats.delivered++;
        deliver({ kind: 'delivered', message });
      });
    }
  }
}
