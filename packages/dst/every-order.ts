// everyOrder: every order in which a few things can happen, not a sample of them. `world` builds a fresh world, and wherever more than
// one thing could happen next it asks `pick(n)` which of the n it is. It is run again until every answer to every question was given.
// A race that needs one exact order is missed by a thousand random runs; inside the world you build, this cannot miss it.
import { requireRuns } from '../contract/contract.api.ts';

export type Pick = (choices: number) => number;

/** Runs every order one after another and returns how many there were. An order that throws stops the walk and is named in the error. */
export async function everyOrder(world: (pick: Pick) => Promise<void>, limit = 1_000_000): Promise<number> {
  let path: { at: number; of: number }[] = [];
  for (let orders = 1; orders <= limit; orders++) {
    let depth = 0;
    const pick: Pick = (of) => {
      requireRuns('every order choices', of);
      const step = path[depth] ?? { at: 0, of };
      if (step.of !== of) throw new Error(`every order: choice ${depth} had ${step.of} ways and now has ${of}; the world must be the same each run`);
      path[depth++] = step;
      return step.at;
    };
    try {
      await world(pick); // one world at a time: they may share a clock or a database
    } catch (error) {
      throw new Error(`every order: order ${orders} [${path.map((s) => s.at).join(' ')}] failed`, { cause: error });
    }
    const turn = path.findLastIndex((s) => s.at + 1 < s.of);
    if (turn < 0) return orders;
    path = path.slice(0, turn + 1).map((s, i) => (i === turn ? { at: s.at + 1, of: s.of } : s));
  }
  throw new RangeError(`every order: more than ${limit} orders; make the world smaller`);
}
