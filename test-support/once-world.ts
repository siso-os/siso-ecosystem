// Asks with one key against a doOnce store, one step at a time, for everyOrder (packages/dst): whoever goes next, whoever crashes,
// whichever write or save fails, and when the claims run out are all choices, so every order of them is tried.
import assert from 'node:assert/strict';
import { doOnce } from '../packages/contract/reliability.api.ts';
import type { Keep, OnceStore } from '../packages/contract/reliability.api.ts';

/** `outside`: a write nothing can take back, its answer kept after it. `inTx`: the write and `keep` in one transaction. */
export interface Bench<Tx> {
  readonly store: OnceStore<number, Tx>;
  /** Every claim now held runs out. */
  readonly runOut: () => Promise<unknown>;
  readonly outside: (n: number) => Promise<unknown>;
  readonly inTx: (n: number, keep: Keep<number, Tx>) => Promise<unknown>;
  readonly written: () => Promise<readonly number[]>;
}
export interface World {
  /** One ask each, all with the same key. */
  readonly bodies: readonly string[];
  readonly inTx: boolean;
  readonly crashes: number; readonly failures: number; readonly runOuts: number;
}
export interface Tally { twice: number; together: number; readonly said: Record<string, number> }
export const tally = (): Tally => ({ twice: 0, together: 0, said: {} });

type How = 'on' | 'fails' | 'fails after';
/** Plays one order and checks everything doOnce promises about it; `sum` counts what the caller asserts over all orders. */
export async function onceWorld<Tx>(pick: (n: number) => number, bench: Bench<Tx>, w: World, sum: Tally): Promise<void> {
  const parked = new Map<number, { readonly at: string; readonly go: (how: How) => void }>();
  /** Who holds the key: an ask that runs, one that died, one whose answer was not saved. True once that claim has run out. */
  const holds = new Map<number, boolean>(), dead = new Set<number>(), made = new Map<number, string>(), trail: string[] = [];
  let stopped = (): void => {}, n = 0, crashes = 0, failures = 0, runOuts = 0, late = false, unsaved = false;
  const faults: string[] = []; // noted, not thrown: doOnce would take a throw for a failed write
  const check = (ok: boolean, broken: string): void => { if (!ok) faults.push(broken); };
  const park = (who: number, at: string): Promise<How> => new Promise((go) => { parked.set(who, { at, go }); stopped(); });
  /** Lets one ask go on until it parks again or is answered; nobody else moves meanwhile. */
  const until = async (move: () => void): Promise<void> => { const stop = new Promise<void>((r) => { stopped = r; }); move(); await stop; };
  const gated = (who: number): OnceStore<number, Tx> => ({
    take: async (...a) => { await park(who, 'take'); return bench.store.take(...a); },
    keep: async (key, claim, value, tx) => {
      if (tx === undefined && await park(who, 'save') !== 'on') { unsaved = true; throw new Error('save failed'); }
      return bench.store.keep(key, claim, value, tx);
    },
    drop: async (...a) => { await park(who, 'drop'); return bench.store.drop(...a); },
  });
  const said = new Map<number, string>();
  const ask = async (who: number, body: string, store = gated(who)): Promise<void> => {
    let kind = 'threw', value: number | null = null;
    try {
      const r = await doOnce<number, Tx>({ store, key: 'k', fingerprint: body, holdMs: 1_000, waits: 1, pause: async () => {} }, async (keep) => {
        if ([...holds.keys()].some((other) => !dead.has(other))) sum.together += 1;
        check([...holds.values()].every(Boolean), `${who} started while a claim that had not run out held the key`);
        holds.set(who, false);
        const how = store === bench.store ? 'on' : await park(who, 'write');
        if (how === 'fails') throw new Error('write failed');
        const answer = ++n;
        made.set(answer, body);
        await (w.inTx ? bench.inTx(answer, keep) : bench.outside(answer));
        if (how === 'fails after') throw new Error('committed, and the reply got lost');
        return answer;
      });
      ({ kind } = r);
      if ('value' in r) ({ value } = r);
    } catch (error) {
      check(/write failed|reply got lost/.test(String(error)), String(error));
    }
    said.set(who, kind);
    sum.said[kind] = (sum.said[kind] ?? 0) + 1;
    trail.push(`${who} ${kind}`);
    if (value !== null) check(made.get(value) === body && (await bench.written()).includes(value), `${who} got ${value}, which its request never wrote`);
    check(kind !== 'lost' || holds.get(who) === true, `${who} was told it lost a claim that had not run out`);
    check(kind !== 'mismatch' || new Set(w.bodies).size > 1, 'the same body was refused');
    if (kind !== 'unkept') holds.delete(who);
    stopped();
  };
  const runOut = async (): Promise<void> => { for (const who of holds.keys()) { holds.set(who, true); late = true; } await bench.runOut(); };
  try {
    for (const [who, body] of w.bodies.entries()) await until(() => { void ask(who, body); });
    while (parked.size > 0 && faults.length === 0) {
      const moves: (readonly [string, () => Promise<unknown>])[] = [];
      for (const [who, { at, go }] of parked) {
        const step = (how: How) => () => { parked.delete(who); return until(() => { go(how); }); };
        moves.push([`${who} ${at}`, step('on')]);
        if (failures < w.failures && at === 'save') moves.push([`${who} save fails`, () => { failures += 1; return step('fails')(); }]);
        if (failures < w.failures && at === 'write') {
          moves.push([`${who} write fails`, () => { failures += 1; return step('fails')(); }]);
          if (w.inTx) moves.push([`${who} reply lost`, () => { failures += 1; return step('fails after')(); }]);
        }
        if (crashes < w.crashes && holds.has(who)) {
          moves.push([`${who} dies`, async () => { crashes += 1; parked.delete(who); dead.add(who); unsaved ||= at === 'save'; }]);
        }
      }
      if (runOuts < w.runOuts) moves.push(['claims run out', () => { runOuts += 1; return runOut(); }]);
      const [name, move] = moves[pick(moves.length)] ?? assert.fail('no such move');
      trail.push(name);
      await move();
    }
    // Nothing that happened may block the key for good: once claims have run out, one of the bodies gets an answer.
    await runOut();
    for (const body of w.bodies) if (!/applied|replayed/.test(said.get(-1) ?? '')) await ask(-1, body, bench.store);
    check(/applied|replayed/.test(said.get(-1) ?? ''), 'the key is blocked for good');
    const writes = (await bench.written()).length;
    if (writes > 1) { sum.twice += 1; check(!w.inTx && (late || unsaved), `written ${writes} times`); }
    check(writes > 0, 'an answer, and nothing written');
    assert.deepEqual(faults, []);
  } catch (error) {
    throw new Error(trail.join(' > '), { cause: error });
  }
}
