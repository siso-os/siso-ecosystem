// The simulation property catalog (Frontier-5 LP02: FoundationDB's BUGGIFY and TEST() macros, Antithesis's assertion
// kinds). An `always` that never broke says little if the dangerous situation never happened, so a run also proves
// that it DID happen: `sometimes(name, cond)` must be true at least once across the batch, and `reachable(name)` must
// be hit. `buggify(name)` marks rare but legal behaviour in the system (a stalled client, a lost ack, a slow heal):
// each seed switches every point on or off at 50% (swarm testing), and an enabled point fires 25% of the times it is
// reached. A report is ok only with zero always-violations, every sometimes and reachable name hit, and every buggify
// point on in at least 10% of the seeds that reached it. Deterministic: the per-seed draws come from the seed.
import { SeededRng } from './rng.ts';

export interface CatalogSpec {
  readonly always?: readonly string[]; readonly sometimes?: readonly string[]; readonly buggify?: readonly string[]
  /** true: every buggify point stays off (the calm control run). */
  readonly buggifyOff?: boolean
}
export interface CatalogReport {
  readonly seeds: number;
  readonly violated: readonly string[];
  readonly missed: readonly string[];
  readonly buggifyRare: readonly string[];
  readonly hits: Readonly<Record<string, number>>;
  readonly buggifyOn: Readonly<Record<string, { readonly on: number; readonly seen: number }>>;
  readonly ok: boolean;
}

export class Catalog {
  readonly #always = new Map<string, number>();
  readonly #sometimes = new Map<string, number>();
  readonly #buggify = new Map<string, { on: number; seen: number }>();
  #enabled = new Map<string, boolean>();
  #rng = new SeededRng(0);
  #seeds = 0;
  readonly #off: boolean;

  constructor(spec: CatalogSpec = {}) {
    this.#off = spec.buggifyOff === true;
    for (const n of spec.always ?? []) this.#always.set(n, 0);
    for (const n of spec.sometimes ?? []) this.#sometimes.set(n, 0);
    for (const n of spec.buggify ?? []) this.#buggify.set(n, { on: 0, seen: 0 });
  }

  /** A new seed: buggify decisions are redrawn from it. */
  beginSeed(seed: number): void {
    this.#seeds++;
    this.#enabled = new Map();
    this.#rng = new SeededRng((seed ^ 0x2545f491) >>> 0);
  }

  always(name: string, cond: boolean): void { this.#always.set(name, (this.#always.get(name) ?? 0) + (cond ? 0 : 1)); }
  sometimes(name: string, cond: boolean): void { this.#sometimes.set(name, (this.#sometimes.get(name) ?? 0) + (cond ? 1 : 0)); }
  reachable(name: string): void { this.sometimes(name, true); }
  unreachable(name: string): void { this.always(name, false); }

  /** True when this seed enabled the point and it fires now. The first call in a seed decides on/off for the seed. */
  buggify(name: string): boolean {
    if (this.#off) return false;
    let on = this.#enabled.get(name);
    if (on === undefined) {
      on = this.#rng.chance(0.5);
      this.#enabled.set(name, on);
      const b = this.#buggify.get(name) ?? { on: 0, seen: 0 };
      this.#buggify.set(name, { on: b.on + (on ? 1 : 0), seen: b.seen + 1 });
    }
    return on && this.#rng.chance(0.25);
  }

  report(): CatalogReport {
    const violated = [...this.#always].filter(([, n]) => n > 0).map(([k]) => k).toSorted();
    const missed = [...this.#sometimes].filter(([, n]) => n === 0).map(([k]) => k).toSorted();
    const buggifyRare = [...this.#buggify].filter(([, b]) => b.seen === 0 || b.on < b.seen * 0.1).map(([k]) => k).toSorted();
    return {
      seeds: this.#seeds, violated, missed, buggifyRare,
      hits: Object.fromEntries(this.#sometimes), buggifyOn: Object.fromEntries(this.#buggify),
      ok: violated.length === 0 && missed.length === 0 && buggifyRare.length === 0,
    };
  }
}
