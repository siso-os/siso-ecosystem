// SimulationClock: logical monotonic time and a binary-heap event queue ordered by (at, seq).
import { invariant } from '../contract/index.ts';
import { boundedLoop } from '../contract/contract.api.ts';
import type { MonotonicMs } from '../contract/index.ts';

type Scheduled = { readonly at: number; readonly seq: number; readonly run: () => void };

const before = (a: Scheduled, b: Scheduled): boolean => a.at < b.at || (a.at === b.at && a.seq < b.seq);

export class SimulationClock {
  #now = 0;
  #seq = 0;
  readonly #heap: Scheduled[] = [];

  now(): MonotonicMs {
    return this.#now as MonotonicMs;
  }

  get pending(): number {
    return this.#heap.length;
  }

  /** Runs `run` after `delayMs` logical milliseconds; ties run in scheduling order. */
  schedule(delayMs: number, run: () => void): void {
    invariant(Number.isSafeInteger(delayMs) && delayMs >= 0, `schedule: delay must be a non-negative integer, got ${delayMs}`);
    const at = this.#now + delayMs;
    invariant(Number.isSafeInteger(at), 'schedule: virtual time overflow');
    this.#push({ at, seq: this.#seq++, run });
  }

  /** Runs the earliest event; returns false when the queue is empty. */
  step(): boolean {
    const next = this.#pop();
    if (next === undefined) return false;
    invariant(next.at >= this.#now, 'clock: time never runs backwards');
    this.#now = next.at;
    next.run();
    return true;
  }

  /** Drains the queue, at most `maxEvents` events; returns how many ran. */
  runUntilIdle(maxEvents: number): number {
    let ran = 0;
    boundedLoop(maxEvents + 1, () => {
      if (!this.step()) return false;
      ran++;
      return true;
    });
    return ran;
  }

  #push(item: Scheduled): void {
    const heap = this.#heap;
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const p = heap[parent];
      if (p === undefined || !before(item, p)) break;
      heap[i] = p;
      i = parent;
    }
    heap[i] = item;
  }

  #pop(): Scheduled | undefined {
    const heap = this.#heap;
    const top = heap[0];
    const last = heap.pop();
    if (top === undefined || last === undefined || heap.length === 0) return top;
    let i = 0;
    for (let depth = 0; depth <= heap.length; depth++) {
      const l = 2 * i + 1;
      const r = l + 1;
      let smallest = last;
      let at = -1;
      const left = heap[l];
      const right = heap[r];
      if (left !== undefined && before(left, smallest)) { smallest = left; at = l; }
      if (right !== undefined && before(right, smallest)) { smallest = right; at = r; }
      if (at < 0) break;
      heap[i] = smallest;
      i = at;
    }
    heap[i] = last;
    return top;
  }
}

// Both APIs share the same stable priority queue and jump-to-next-event step().
export { SimulationClock as VClock };
