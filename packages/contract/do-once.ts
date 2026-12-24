// doOnce: a request that is sent twice runs once, also when both copies arrive at the same moment or a process dies half way.
//   first in          claims the key, runs, and its answer is kept under the key
//   same body again   waits a little (5 s unless told otherwise), then gets the kept answer, or 'conflict': still running, ask again
//   another body      'mismatch', refused. Never waits, never runs
//   the run throws    the write failed: the key is given back and the error goes to the caller (as the first of an
//                     AggregateError when giving the key back failed too)
//   the write worked, saving its answer did not    'unkept', with the answer: the caller is told the write went through, and the key
//                     stays claimed. Giving it back would run the write again
//   a crash           the key stays claimed until `holdMs` has passed, then the next ask with the same body runs it
// A RUN THAT OUTLIVES ITS CLAIM: after `holdMs` the next ask may start while the slow run is still going. Only one of the two can
// keep an answer; the other is told 'lost' and should ask again with the same key. What happens to its write depends on where it is:
//   in the store's own database   call `keep(answer, tx)` as the last statement of the write's transaction. A run that lost its claim
//                                 throws there and is rolled back, and a crash leaves both the write and the answer, or neither.
//                                 Two copies are never both committed, whatever the timing. But if every run is slower than
//                                 `holdMs`, asks can go on taking over from each other and none finishes: set it well above a slow run.
//   anywhere else (a payment, a message)   nothing can take the write back. Once `holdMs` has passed, a second one can happen in
//                                 two cases: the run is still going, or its answer was never saved (the process died between the two,
//                                 or 'unkept'). Give the run a time limit well under `holdMs`, and send the same key on to the other side.
// The store has no way to look without claiming, so "look, then save" cannot be written. Its key must name who asked and what for
// ("<caller>:<route>:<key they sent>"), or one caller is handed another's answer.
import { setTimeout as sleep } from 'node:timers/promises';
import { invariant } from './assert.ts';

export type Taken<R> =
  | { readonly kind: 'mine'; readonly claim: string }
  | { readonly kind: 'running'; readonly why?: string }
  | { readonly kind: 'kept'; readonly value: R }
  | { readonly kind: 'mismatch' };

/** Where claims and answers live. Each call is one indivisible step in the store. `Tx` is the store's own transaction. */
export interface OnceStore<R, Tx = never> {
  /** Claims a key nobody holds, or one whose claim ran out with no answer. Every claim gets a name never used before. */
  take(key: string, fingerprint: string, holdMs: number): Promise<Taken<R>>;
  /** Keeps the answer if `claim` still holds the key (a claim that ran out and that nobody took over still holds it), else false. */
  keep(key: string, claim: string, value: R, tx?: Tx): Promise<boolean>;
  /** Gives the key back if `claim` still holds it and has no answer; otherwise does nothing. */
  drop(key: string, claim: string): Promise<void>;
}

export interface Ask<R, Tx = never> {
  readonly store: OnceStore<R, Tx>;
  readonly key: string;
  /** Equal for equal requests, whatever order their fields came in: `canonicalJson(body)`. */
  readonly fingerprint: string;
  /** How long a crash may block the key, and how long a run may take. */
  readonly holdMs: number;
  /** How often a second ask looks again before it answers 'conflict' (50), and the rest between looks (100 ms). */
  readonly waits?: number;
  readonly pause?: () => Promise<unknown>;
}

export type Idempotent<R> =
  | { readonly kind: 'applied'; readonly value: R }
  | { readonly kind: 'replayed'; readonly value: R }
  | { readonly kind: 'mismatch'; readonly error: string }
  | { readonly kind: 'conflict'; readonly error: string };
/** The run outlived its claim and another one took over: this answer is not the one that was kept. */
export interface Lost { readonly kind: 'lost'; readonly error: string }
/** The write went through and its answer could not be saved. The key stays claimed until `holdMs` has passed. */
export interface Unkept<R> { readonly kind: 'unkept'; readonly value: R; readonly error: string }

/** Keeps the answer inside the write's own transaction. Throws when the claim was lost, so that the transaction rolls back. */
export type Keep<R, Tx = never> = (value: R, tx: Tx) => Promise<void>;

/** Runs `run` once per key; see the top of this file. A write outside the store's database ignores `keep` and just returns its answer. */
export async function doOnce<R, Tx = never>(ask: Ask<R, Tx>, run: (keep: Keep<R, Tx>) => Promise<R>): Promise<Idempotent<R> | Lost | Unkept<R>> {
  const { store, key, fingerprint, holdMs, waits = 50, pause = () => sleep(100) } = ask;
  invariant(key.length > 0 && key.length <= 255, 'do once: key must be 1..255 characters');
  invariant(holdMs > 0, 'do once: holdMs must be more than 0');
  const take = async (left: number): Promise<Taken<R>> => {
    const got = await store.take(key, fingerprint, holdMs);
    if (got.kind !== 'running' || left <= 0) return got;
    await pause();
    return take(left - 1);
  };
  const got = await take(waits);
  if (got.kind === 'mismatch') return { kind: 'mismatch', error: `key '${key}' was used with a different request body` };
  if (got.kind === 'running') return { kind: 'conflict', error: got.why ?? `key '${key}' is still being processed` };
  if (got.kind === 'kept') return { kind: 'replayed', value: got.value };
  const { claim } = got;
  const lost: Lost = { kind: 'lost', error: `key '${key}': this run outlived its claim and another took over; ask again for the answer that counts` };
  const state: { kept?: boolean } = {};
  let value: R;
  try {
    value = await run(async (answer, tx) => {
      state.kept = await store.keep(key, claim, answer, tx);
      if (!state.kept) throw new Error(lost.error);
    });
  } catch (error) {
    if (state.kept === false) return lost;
    try { await store.drop(key, claim); } catch (stuck) {
      const held = `key '${key}' could not be given back: it stays claimed until ${holdMs} ms have passed`;
      throw new AggregateError([error, stuck], `${String(error)}; and ${held}`, { cause: stuck });
    }
    throw error;
  }
  try {
    return state.kept ?? await store.keep(key, claim, value) ? { kind: 'applied', value } : lost;
  } catch (error) {
    return { kind: 'unkept', value, error: `key '${key}': the write went through but its answer was not saved: ${String(error)}` };
  }
}
