// doOnce and onceHere on a real SQLite database. Imports only Node and the module, so it runs in any repo that takes a copy.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { doOnce } from './do-once.ts';
import { ONCE_TABLE_SQLITE, forgetOnce, onceHere, sqliteOnceStore } from './once-sqlite.ts';
import type { OnceRun } from './once-sqlite.ts';

const shop = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(ONCE_TABLE_SQLITE);
  db.exec(ONCE_TABLE_SQLITE);
  db.exec('CREATE TABLE orders (n INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT)');
  const run: OnceRun = (sql, params) => db.prepare(sql).all(...params);
  const order = (what: string): number => Number(run('INSERT INTO orders (what) VALUES (?1) RETURNING n', [what])[0]?.['n']);
  const inTx = <R>(work: () => R): R => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = work(); db.exec('COMMIT'); return r; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return { db, run, order, inTx, orders: () => run('SELECT what FROM orders ORDER BY n', []).map((r) => r['what']) };
};
const slot = { key: 'ann:book:7', fingerprint: '{"at":"10:00"}' };

test('the same ask twice writes once and is told the same thing; another ask with its key is refused', () => {
  const { run, order, inTx, orders } = shop();
  const ask = (fingerprint = slot.fingerprint) => inTx(() => onceHere(run, { key: slot.key, fingerprint }, () => order('cut'), 0));
  assert.deepEqual(ask(), { kind: 'applied', value: 1 });
  assert.deepEqual(ask(), { kind: 'replayed', value: 1 });
  assert.equal(ask('{"at":"11:00"}').kind, 'mismatch');
  assert.deepEqual(orders(), ['cut']);
});

test('a write that fails leaves nothing behind, whether the transaction is rolled back or the error is caught inside it', () => {
  const { run, order, inTx, orders } = shop();
  const broken = () => onceHere(run, slot, () => { order('half'); throw new Error('no stock'); }, 0);
  assert.throws(() => inTx(broken), /no stock/);
  assert.deepEqual(orders(), []);
  inTx(() => { assert.throws(broken, /no stock/); });
  assert.equal(inTx(() => onceHere(run, slot, () => order('cut'), 0)).kind, 'applied');
});

test('an answer that has to be waited for is refused, not kept as an empty one', () => {
  const { run, inTx } = shop();
  assert.throws(() => inTx(() => onceHere(run, slot, async () => 1, 0)), /belongs in doOnce/);
  assert.deepEqual(run('SELECT * FROM once', []), []);
});

test('outside the database: a second ask waits, a crash holds the key until its claim runs out, and a late answer is told it lost', async () => {
  const { run } = shop();
  let now = 1_000, sent = 0;
  const store = sqliteOnceStore<number>(run, () => now);
  const ask = (send: () => Promise<number>) => doOnce({ store, ...slot, holdMs: 500, waits: 0 }, send);
  let answer: (n: number) => void = () => {};
  const slow = ask(() => { sent += 1; return new Promise<number>((done) => { answer = done; }); });
  await Promise.resolve();
  assert.equal((await ask(async () => ++sent)).kind, 'conflict');
  now += 500;
  assert.deepEqual(await ask(async () => ++sent), { kind: 'applied', value: 2 });
  answer(1);
  assert.equal((await slow).kind, 'lost');
  assert.deepEqual(await ask(async () => ++sent), { kind: 'replayed', value: 2 });
  assert.equal(sent, 2);
});

test('one table for both: a message that is still on its way keeps the same key from being written here', async () => {
  const { run, order, inTx } = shop();
  const store = sqliteOnceStore<number>(run, () => 0);
  assert.equal((await store.take(slot.key, slot.fingerprint, 100)).kind, 'mine');
  assert.equal(inTx(() => onceHere(run, slot, () => order('cut'), 99)).kind, 'conflict');
  assert.equal(inTx(() => onceHere(run, slot, () => order('cut'), 100)).kind, 'applied');
});

test('the body is not stored, and an old key is forgotten', () => {
  const { run, order, inTx } = shop();
  inTx(() => onceHere(run, slot, () => order('cut'), 1_000));
  const [row] = run('SELECT fingerprint FROM once', []);
  assert.match(String(row?.['fingerprint']), /^[0-9a-f]{64}$/);
  assert.equal(forgetOnce(run, 100, 1_100), 0);
  assert.equal(forgetOnce(run, 100, 1_102), 1);
  assert.equal(inTx(() => onceHere(run, slot, () => order('cut'), 1_200)).kind, 'applied');
});

test('a key may be 255 characters and no longer, and a claim that was thrown away under the write is said by its key', () => {
  const { run, order, inTx, orders } = shop();
  const ask = (key: string, write: () => number) => inTx(() => onceHere(run, { key, fingerprint: 'a' }, write, 0));
  assert.equal(ask('k'.repeat(255), () => order('cut')).kind, 'applied');
  assert.throws(() => ask('k'.repeat(256), () => order('cut')), /1\.\.255/);
  assert.throws(() => ask('', () => order('cut')), /1\.\.255/);
  assert.throws(() => ask(slot.key, () => { run('DELETE FROM once WHERE key = ?1', [slot.key]); return order('cut'); }), /'ann:book:7' was taken over/);
  assert.deepEqual(orders(), ['cut']);
});
