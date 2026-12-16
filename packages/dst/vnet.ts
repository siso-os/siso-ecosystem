import { invariant } from '../contract/index.ts';
import type { SimulationClock } from './clock.ts';
import type { Xoshiro256 } from './rng.ts';

export interface Faults {
  readonly drop?: number;
  readonly duplicate?: number;
  /** Probability of holding a copy for an extra 1..delayMs+1 ticks. */
  readonly reorder?: number;
  readonly delayMs?: number;
}

/** Directed links. A cut drops packets both at send time and in flight. */
export class VNet {
  readonly #clock: SimulationClock;
  readonly #rng: Xoshiro256;
  readonly #cuts = new Map<string, Set<string>>();
  readonly #faults: Required<Faults>;

  constructor(clock: SimulationClock, rng: Xoshiro256, faults: Faults = {}) {
    this.#clock = clock;
    this.#rng = rng;
    const { drop = 0, duplicate = 0, reorder = 0, delayMs = 0 } = faults;
    invariant(Number.isSafeInteger(delayMs) && delayMs >= 0, 'invalid delayMs');
    for (const p of [drop, duplicate, reorder]) invariant(p >= 0 && p <= 1, 'invalid fault probability');
    this.#faults = { drop, duplicate, reorder, delayMs };
  }

  partition(from: string, to: string, cut = true): void {
    const links = this.#cuts.get(from) ?? new Set<string>();
    if (cut) links.add(to);
    else links.delete(to);
    this.#cuts.set(from, links);
  }

  send<T>(from: string, to: string, packet: T, deliver: (value: T) => void): void {
    const { drop, duplicate, reorder, delayMs } = this.#faults;
    const blocked = () => this.#cuts.get(from)?.has(to);
    if (blocked() || this.#rng.chance(drop)) return;
    const copies = this.#rng.chance(duplicate) ? 2 : 1;
    for (let i = 0; i < copies; i++) {
      const extra = this.#rng.chance(reorder) ? 1 + Math.floor(this.#rng.float() * (delayMs + 1)) : 0;
      const copy = structuredClone(packet);
      this.#clock.schedule(delayMs + extra, () => {
        if (!blocked()) deliver(copy);
      });
    }
  }
}
