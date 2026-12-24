// Every order in which asks with one key, a crash, a failure and claims running out can meet, then the same worlds with a planted
// mistake in the store. The rules an order is held to are in test-support/once-world.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onceWorld, tally } from '../../test-support/once-world.ts';
import type { Bench, World } from '../../test-support/once-world.ts';
import { everyOrder } from '../dst/index.ts';
import { InvariantError } from './contract.api.ts';
import { IdempotencyLedger, doOnce } from './reliability.api.ts';
import type { Ask, OnceStore } from './reliability.api.ts';

type Tx = 'tx';
type Store = OnceStore<number, Tx>;
const memory = (wrap: (s: Store) => Store = (s) => s): Bench<Tx> => {
  let now = 0;
  const writes: number[] = [];
  return {
    store: wrap(new IdempotencyLedger<number>({ maxKeys: 4, now: () => now })),
    runOut: async () => { now += 1_000; },
    outside: async (n) => writes.push(n),
    inTx: async (n, keep) => { await keep(n, 'tx'); writes.push(n); },
    written: async () => writes,
  };
};
const play = async (w: World, wrap?: (s: Store) => Store) => {
  const sum = tally();
  return { orders: await everyOrder((pick) => onceWorld(pick, memory(wrap), w, sum)), ...sum };
};
const SAME = ['pay 5', 'pay 5'], OTHER = ['pay 5', 'pay 6'];
const calm = { crashes: 0, failures: 0, runOuts: 0 }, storm = { crashes: 1, failures: 1, runOuts: 2 };

test('two asks at the same moment write once in every order, and both get that answer or are told it still runs', async () => {
  for (const inTx of [true, false]) {
    const same = await play({ bodies: SAME, inTx, ...calm });
    assert.deepEqual([same.orders, same.twice, same.together], [inTx ? 6 : 12, 0, 0]);
    assert.deepEqual(Object.keys(same.said).toSorted(), ['applied', 'conflict', 'replayed']);
    const other = await play({ bodies: OTHER, inTx, ...calm });
    assert.deepEqual([other.orders, other.twice, other.together], [inTx ? 4 : 6, 0, 0]);
  }
});

test('kept in the write\'s transaction: a crash, a failure and claims that run out never leave two writes', async () => {
  const same = await play({ bodies: SAME, inTx: true, ...storm });
  assert.deepEqual([same.orders, same.twice], [2_100, 0]);
  assert.ok(same.together > 0 && (same.said['lost'] ?? 0) > 0, 'a run that outlived its claim met the next one, and was told so');
  const other = await play({ bodies: OTHER, inTx: true, ...storm });
  assert.deepEqual([other.orders, other.twice], [494, 0]);
});

test('three asks at once, one crash and one run-out: one write', async () => {
  const r = await play({ bodies: [...SAME, 'pay 5'], inTx: true, crashes: 1, failures: 0, runOuts: 1 });
  assert.deepEqual([r.orders, r.twice], [1_710, 0]);
});

test('kept after a write nothing can take back: a second one happens only when a claim ran out on a live run or on an unsaved answer', async () => {
  const r = await play({ bodies: SAME, inTx: false, ...storm }); // onceWorld fails any other second write
  assert.equal(r.orders, 7_108);
  assert.ok(r.twice > 0 && (r.said['unkept'] ?? 0) > 0);
});

const PLANTED: Readonly<Record<string, readonly [World, (s: Store) => Store]>> = {
  'looks first and claims later': [{ bodies: SAME, inTx: false, ...calm }, (s) => {
    const seen = new Map<string, number>();
    return { ...bound(s),
      take: async (key) => { const value = seen.get(key); return value === undefined ? { kind: 'mine', claim: 'x' } : { kind: 'kept', value }; },
      keep: async (key, _claim, value) => { seen.set(key, value); return true; } };
  }],
  'takes any body for the same': [{ bodies: OTHER, inTx: true, ...calm }, (s) => ({ ...bound(s), take: (key, _body, ms) => s.take(key, 'one', ms) })],
  'never lets a claim run out': [{ bodies: SAME, inTx: true, ...storm }, (s) =>
    ({ ...bound(s), take: (key, body) => s.take(key, body, Infinity) })],
  'lets go of a key it no longer holds': [{ bodies: SAME, inTx: true, ...storm }, (s) => {
    let last = '';
    return { ...bound(s), drop: (key) => s.drop(key, last),
      take: async (...a) => { const t = await s.take(...a); if (t.kind === 'mine') last = t.claim; return t; } };
  }],
  'keeps the answer of a run that lost its claim': [{ bodies: SAME, inTx: true, ...storm }, (s) =>
    ({ ...bound(s), keep: async (...a) => { await s.keep(...a); return true; } })],
  'gives the key back when saving fails': [{ bodies: SAME, inTx: false, crashes: 0, failures: 1, runOuts: 0 }, (s) => {
    let last = '';
    return { ...bound(s), take: async (key, body, ms) => {
      if (last !== '') await s.drop(key, last);
      const t = await s.take(key, body, ms);
      last = t.kind === 'mine' ? t.claim : '';
      return t;
    } };
  }],
};
const bound = (s: Store): Store => ({ take: (...a) => s.take(...a), keep: (...a) => s.keep(...a), drop: (...a) => s.drop(...a) });
for (const [name, [world, wrap]] of Object.entries(PLANTED)) {
  test(`planted: a store that ${name} is caught`, () => assert.rejects(play(world, wrap), /every order: order \d+ .* failed/));
}

const ask = (over: Partial<Ask<number, Tx>> = {}): Ask<number, Tx> => ({
  store: new IdempotencyLedger<number>({ maxKeys: 1 }), key: 'k', fingerprint: 'b', holdMs: 1_000, waits: 3, pause: async () => {}, ...over });

test('a second ask looks again as often as it was told, then says the first still runs, or why it may not start', async () => {
  const store = new IdempotencyLedger<number>({ maxKeys: 1 });
  await store.take('k', 'b', 1_000);
  let rests = 0;
  const never = () => assert.fail('ran a second time');
  const pause = async (): Promise<void> => { rests += 1; };
  assert.deepEqual(await doOnce(ask({ store, pause }), never), { kind: 'conflict', error: "key 'k' is still being processed" });
  assert.equal(rests, 3);
  assert.deepEqual(await doOnce(ask({ store, key: 'other' }), never), { kind: 'conflict', error: 'idempotency ledger full: 1 keys still running' });
  assert.deepEqual(await doOnce(ask({ store, fingerprint: 'c', pause }), never), { kind: 'mismatch', error: "key 'k' was used with a different request body" });
  assert.equal(rests, 3, 'another body never waits');
});

test('without a rest of its own, a second ask rests a tenth of a second between looks', async () => {
  const store = new IdempotencyLedger<number>({ maxKeys: 1 });
  const got = await store.take('k', 'b', 1_000);
  setTimeout(() => { if (got.kind === 'mine') void store.keep('k', got.claim, 7); }, 20);
  const t0 = performance.now();
  assert.deepEqual(await doOnce({ store, key: 'k', fingerprint: 'b', holdMs: 1_000 }, () => assert.fail('ran')), { kind: 'replayed', value: 7 });
  assert.ok(performance.now() - t0 >= 95);
});

test('saving the answer fails: the caller gets the answer, and the key is not given back', async () => {
  const s = new IdempotencyLedger<number>({ maxKeys: 1 });
  const store: Store = { ...bound(s), keep: async () => { throw new Error('disk full'); } };
  assert.deepEqual(await doOnce(ask({ store }), async () => 5),
    { kind: 'unkept', value: 5, error: "key 'k': the write went through but its answer was not saved: Error: disk full" });
  assert.equal((await doOnce(ask({ store }), () => assert.fail('ran again'))).kind, 'conflict');
});

test('the write fails and the key cannot be given back: the caller hears both', async () => {
  const store: Store = { ...bound(new IdempotencyLedger<number>({ maxKeys: 1 })), drop: async () => { throw new Error('gone'); } };
  await assert.rejects(doOnce(ask({ store }), async () => { throw new Error('write failed'); }), (e: AggregateError) =>
    /write failed; and key 'k' could not be given back: it stays claimed until 1000 ms/.test(e.message) && /write failed/.test(String(e.errors[0])));
});

test('a key of 1 to 255 characters and a hold of more than nothing, or it is refused before anything runs', async () => {
  const run = async () => 1;
  for (const bad of [{ key: '' }, { key: 'k'.repeat(256) }, { holdMs: 0 }, { holdMs: Number.NaN }]) await assert.rejects(doOnce(ask(bad), run), InvariantError);
  assert.equal((await doOnce(ask({ key: 'k'.repeat(255), holdMs: 1 }), run)).kind, 'applied');
});
