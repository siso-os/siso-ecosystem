// Every order in which asks with one key, a crash, a failure and claims running out can meet, then the same worlds with a planted
// mistake in the store. The rules an order is held to are in test-support/once-world.ts.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { onceWorld, tally } from '../../test-support/once-world.ts';
import type { Bench, World } from '../../test-support/once-world.ts';
import { everyOrder } from '../dst/index.ts';
import { InvariantError } from './contract.api.ts';
import { IdempotencyLedger, ONCE_TABLE_SQLITE, doOnce, sqliteOnceStore } from './reliability.api.ts';
import type { Ask, OnceRun, OnceStore } from './reliability.api.ts';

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
  assert.deepEqual([same.orders, same.twice, same.together], [2_100, 0, 1_172], 'a run that outlived its claim met the next one');
  assert.ok((same.said['lost'] ?? 0) > 0, 'and was told so');
  const other = await play({ bodies: OTHER, inTx: true, ...storm });
  assert.deepEqual([other.orders, other.twice], [494, 0]);
});

test('three asks at once, one crash and one run-out: one write', async () => {
  const r = await play({ bodies: [...SAME, 'pay 5'], inTx: true, crashes: 1, failures: 0, runOuts: 1 });
  assert.deepEqual([r.orders, r.twice], [1_710, 0]);
});

test('kept after a write nothing can take back: a second one happens only after a claim has run out', async () => {
  const r = await play({ bodies: SAME, inTx: false, ...storm }); // onceWorld fails any other second write
  assert.equal(r.orders, 7_108);
  assert.ok(r.twice > 0 && (r.said['unkept'] ?? 0) > 0);
});

test('the SQLite store keeps the same promise in every order, on a real database', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`${ONCE_TABLE_SQLITE}; CREATE TABLE writes (n INTEGER)`);
  let now = 0;
  const run: OnceRun = (sql, params) => db.prepare(sql).all(...params);
  const write = async (n: number) => run('INSERT INTO writes VALUES (?1)', [n]);
  const bench: Bench<OnceRun> = {
    store: sqliteOnceStore<number>(run, () => now),
    runOut: async () => { now += 1_000; },
    outside: write,
    inTx: async (n, keep) => {
      db.exec('BEGIN');
      try { await write(n); await keep(n, run); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    written: async () => run('SELECT n FROM writes', []).map((r) => Number(r['n'])),
  };
  const every = async (w: World) => {
    const sum = tally();
    return [await everyOrder((pick) => { db.exec('DELETE FROM once; DELETE FROM writes'); return onceWorld(pick, bench, w, sum); }), sum.twice];
  };
  assert.deepEqual(await every({ bodies: SAME, inTx: true, ...storm }), [2_100, 0]);
  assert.deepEqual(await every({ bodies: OTHER, inTx: true, ...storm }), [494, 0]);
  assert.deepEqual(await every({ bodies: SAME, inTx: false, ...calm }), [12, 0]);
});

const bound = (s: Store): Store => ({ take: (...a) => s.take(...a), keep: (...a) => s.keep(...a), drop: (...a) => s.drop(...a) });
/** A store with a mistake, the world it is played in, and the first order that shows it with what the referee says about it. */
const PLANTED: Readonly<Record<string, readonly [World, (s: Store) => Store, string, readonly string[]]>> = {
  'looks first and claims later': [{ bodies: SAME, inTx: false, ...calm }, (s) => {
    const seen = new Map<string, number>();
    return { ...bound(s),
      take: async (key) => { const value = seen.get(key); return value === undefined ? { kind: 'mine', claim: 'x' } : { kind: 'kept', value }; },
      keep: async (key, _claim, value) => { seen.set(key, value); return true; } };
  },
    '0 take > 1 take > 0 write > 1 write > 0 save > 0 applied > 1 save > 1 applied > -1 replayed',
    ['1 started while a claim that had not run out held the key', 'written 2 times']],
  'takes any body for the same': [{ bodies: OTHER, inTx: true, ...calm }, (s) => ({ ...bound(s), take: (key, _body, ms) => s.take(key, 'one', ms) }),
    '0 take > 1 take > 0 write > 0 applied > 1 take > 1 replayed > -1 replayed',
    ['1 got 1, which its request never wrote']],
  'refuses the same body': [{ bodies: SAME, inTx: true, ...calm }, (s) => {
    let asked = 0;
    return { ...bound(s), take: (key, _body, ms) => s.take(key, String(++asked), ms) };
  },
    '0 take > 1 take > 1 mismatch > 0 write > 0 applied > -1 mismatch > -1 mismatch',
    ['the same body was refused', 'the same body was refused', 'the same body was refused', 'the key is blocked for good']],
  'answers without a write': [{ bodies: SAME, inTx: true, ...calm }, (s) => ({ ...bound(s), take: async () => ({ kind: 'kept', value: 9 }) }),
    '0 take > 0 replayed > 1 take > 1 replayed > -1 replayed',
    ['0 got 9, which its request never wrote',
      '1 got 9, which its request never wrote',
      '-1 got 9, which its request never wrote',
      'an answer, and nothing written']],
  'breaks while the answer is saved in the transaction': [{ bodies: SAME, inTx: true, ...calm }, (s) =>
    ({ ...bound(s), keep: async (_key, _claim, _value, tx) => { throw new Error(`broke in ${tx}`); } }),
    '0 take > 1 take > 0 write > 1 take > 1 conflict > 0 drop > 0 threw > -1 threw > -1 threw',
    ['Error: broke in tx', 'Error: broke in tx', 'Error: broke in tx', 'the key is blocked for good', 'an answer, and nothing written']],
  'never lets a claim run out': [{ bodies: SAME, inTx: true, ...storm }, (s) =>
    ({ ...bound(s), take: (key, body) => s.take(key, body, Infinity) }),
    '0 take > 1 take > 0 write fails > 1 take > 1 conflict > 0 dies > -1 conflict > -1 conflict',
    ['the key is blocked for good', 'an answer, and nothing written']],
  'lets go of a key it no longer holds': [{ bodies: SAME, inTx: true, ...storm }, (s) => {
    let last = '';
    return { ...bound(s), drop: (key) => s.drop(key, last),
      take: async (...a) => { const t = await s.take(...a); if (t.kind === 'mine') last = t.claim; return t; } };
  },
    '0 take > 1 take > 0 write fails > claims run out > 1 take > 0 drop > 0 threw > 1 write > 1 lost > -1 applied',
    ['1 was told it lost a claim that had not run out']],
  'keeps the answer of a run that lost its claim': [{ bodies: SAME, inTx: true, ...storm }, (s) =>
    ({ ...bound(s), keep: async (...a) => { await s.keep(...a); return true; } }),
    '0 take > 1 take > claims run out > 1 take > 0 write > 0 applied > 1 write > 1 applied > -1 replayed',
    ['written 2 times']],
  'gives the key back when saving fails': [{ bodies: SAME, inTx: false, crashes: 0, failures: 1, runOuts: 0 }, (s) => {
    let last = '';
    return { ...bound(s), take: async (key, body, ms) => {
      if (last !== '') await s.drop(key, last);
      const t = await s.take(key, body, ms);
      last = t.kind === 'mine' ? t.claim : '';
      return t;
    } };
  },
    '0 take > 1 take > 0 write > 1 write > 0 save > 0 lost > 1 save > 1 applied > -1 replayed',
    ['1 started while a claim that had not run out held the key', '0 was told it lost a claim that had not run out', 'written 2 times']],
};
for (const [name, [world, wrap, order, faults]] of Object.entries(PLANTED)) {
  test(`planted: a store that ${name} is caught`, () => assert.rejects(play(world, wrap), (e: Error) => {
    const played = e.cause as Error, { actual } = played.cause as { readonly actual: unknown };
    assert.deepEqual([played.message, actual], [order, faults]);
    return true;
  }));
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
