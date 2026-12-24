// The Postgres store on a real PostgreSQL 16: every order of two asks, one crash, one failure and a run-out; the moments between two
// statements; and real processes with one key each round, some of which die half way.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { onceWorld, tally } from '../../test-support/once-world.ts';
import type { Bench, World } from '../../test-support/once-world.ts';
import { must } from '../../test-support/support.ts';
import { together } from '../../test-support/together.ts';
import { everyOrder } from '../dst/index.ts';
import { findPgBin, onceTableSql, PgConn, pgOnceStore, TempCluster } from './index.ts';
import type { OnceQuery } from './index.ts';

const cluster = new TempCluster(must(findPgBin(), 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip'));
cluster.start();
const at = { socketDir: cluster.socketDir, port: cluster.port, database: 'postgres' };
const a = await PgConn.connect(at), b = await PgConn.connect(at);
after(async () => { await a.close(); await b.close(); cluster.stop(); });
const sql = (c: PgConn): OnceQuery => (text, params) => c.queryObjects(text, params);
await a.query("SET statement_timeout = '5s'"); // a wait that never ends is a red test, not a stuck run
await a.query(`${onceTableSql('once')}; CREATE TABLE writes (key text, n int)`);
const store = pgOnceStore<number>(sql(a), 'once');
const runOut = () => a.query("UPDATE once SET held_until = clock_timestamp() - interval '1 ms'");
const fresh = () => a.query('DELETE FROM once; DELETE FROM writes');
const write = (c: PgConn, n: number) => c.queryParams('INSERT INTO writes VALUES ($1, $2)', ['k', String(n)]);

const bench: Bench<OnceQuery> = {
  store, runOut,
  outside: (n) => write(a, n),
  inTx: async (n, keep) => {
    await b.query('BEGIN');
    try { await write(b, n); await keep(n, sql(b)); await b.query('COMMIT'); } catch (error) { await b.query('ROLLBACK'); throw error; }
  },
  written: async () => (await a.queryObjects('SELECT n FROM writes')).map((r) => Number(r['n'])),
};

test('every order of two asks on real tables: one write when the answer is kept in its transaction', { timeout: 30_000 }, async () => {
  const play = async (w: World): Promise<number[]> => {
    const sum = tally();
    return [await everyOrder(async (pick) => { await fresh(); await onceWorld(pick, bench, w, sum); }), sum.twice];
  };
  const SAME = ['pay 5', 'pay 5'], OTHER = ['pay 5', 'pay 6'];
  assert.deepEqual(await play({ bodies: SAME, inTx: true, crashes: 1, failures: 1, runOuts: 1 }), [508, 0]);
  assert.deepEqual(await play({ bodies: OTHER, inTx: true, crashes: 1, failures: 0, runOuts: 1 }), [32, 0]);
  assert.deepEqual(await play({ bodies: SAME, inTx: false, crashes: 0, failures: 0, runOuts: 0 }), [12, 0]);
});

const claimed = async (): Promise<string> => {
  const t = await store.take('k', 'body', 60_000);
  return t.kind === 'mine' ? t.claim : assert.fail(t.kind);
};

test('an ask that wants to take over while the answer is being committed waits, then gets it; rolled back, it takes over', async (t) => {
  t.after(() => b.query('ROLLBACK')); // left open by a failed assertion, it would hold the row against the tests below
  for (const [end, want] of [['COMMIT', 'kept'], ['ROLLBACK', 'mine']] as const) {
    await fresh();
    const claim = await claimed();
    await runOut();
    await b.query('BEGIN');
    assert.equal(await store.keep('k', claim, 5, sql(b)), true, 'run out, but nobody took over: it still holds the key');
    let done = false;
    const second = store.take('k', 'body', 60_000).then((t) => { done = true; return t; });
    await b.query('SELECT pg_sleep(0.05)');
    assert.equal(done, false, 'the second waits for the first to commit');
    await b.query(end);
    assert.equal((await second).kind, want);
  }
});

test('a key given back or answered between the two statements of a claim is running or kept, never a second claim', async () => {
  for (const [between, want] of [['DELETE FROM once', { kind: 'running' }], ["UPDATE once SET answer = '5'", { kind: 'kept', value: 5 }]] as const) {
    await fresh();
    await claimed();
    let calls = 0;
    const slow = pgOnceStore<number>(async (text, params) => { if (++calls === 2) await b.query(between); return sql(a)(text, params); }, 'once');
    assert.deepEqual(await slow.take('k', 'body', 60_000), want);
  }
});

test('the claim lasts as long as it was asked for, by the database\'s clock, and old keys are forgotten', async () => {
  await fresh();
  await claimed();
  const [left] = await a.queryObjects("SELECT extract(epoch FROM held_until - clock_timestamp()) AS s, fingerprint FROM once");
  assert.ok(Number(left?.['s']) > 50 && Number(left?.['s']) <= 60, `${left?.['s']} s left`);
  assert.match(left?.['fingerprint'] ?? '', /^[0-9a-f]{64}$/, 'the body itself is not stored');
  await a.query("UPDATE once SET held_until = clock_timestamp() - interval '1 hour'");
  await claimed();
  const again = await a.queryObjects("SELECT held_until > clock_timestamp() + interval '50 s' AS ok FROM once");
  assert.deepEqual(again.map((r) => r['ok']), ['t'], 'a claim taken over is a whole new one');
  await a.query("UPDATE once SET held_until = clock_timestamp() - interval '1 hour'");
  assert.equal(await store.forget(7_200_000), 0);
  assert.equal(await store.forget(1_800_000), 1);
  assert.throws(() => pgOnceStore(sql(a), 'once; DROP TABLE writes'), /not a plain table name/);
  assert.match(onceTableSql('app.once'), /^CREATE TABLE app\.once \(/);
});

/** Six processes ask for the same 40 keys; four of them die in the first one they claim from round 3, 9, 15 or 21 on: before the
 *  write, after it, after its answer is kept, after the commit. Prints what each was told. */
const ROUNDS = 40;
const six = (how: 'doOnce' | 'look, then save') => together(['-1', '-1', '3', '9', '15', '21'].map((dies) => [import.meta.filename, dies]), `
const { PgConn, pgOnceStore } = await import(${JSON.stringify(join(import.meta.dirname, 'index.ts'))});
const { doOnce } = await import(${JSON.stringify(join(import.meta.dirname, '../contract/reliability.api.ts'))});
const main = await PgConn.connect(${JSON.stringify(at)}), tx = await PgConn.connect(${JSON.stringify(at)});
const q = (c) => (text, params) => c.queryObjects(text, params);
const store = pgOnceStore(q(main), 'once'), dies = Number(process.argv[2]), told = [];
let lost = 0, slow = 0;
const die = (round, place) => { if (dies >= 0 && round >= dies && place === (dies - 3) / 6) process.exit(0); };
const write = async (key, round, keep) => {
  die(round, 0);
  await tx.query('BEGIN');
  const [row] = await tx.queryObjects('INSERT INTO writes VALUES ($1, pg_backend_pid()) RETURNING n', [key]);
  die(round, 1);
  if (round % 5 === 0 && slow-- > 0) await tx.query('SELECT pg_sleep(0.03)'); // outlives its claim
  try { await keep(Number(row.n), q(tx)); die(round, 2); await tx.query('COMMIT'); } catch (e) { await tx.query('ROLLBACK'); throw e; }
  die(round, 3);
  return Number(row.n);
};
await go();
for (let round = 0; round < ${ROUNDS}; round++) {
  const key = 'round-' + round;
  if (${how === 'doOnce'}) {
    if (round % 6 === 3 && round !== dies) await new Promise((r) => setTimeout(r, 15)); // let the one that dies here be first
    const pause = () => new Promise((r) => setTimeout(r, 4));
    const ask = () => doOnce({ store, key, fingerprint: 'body', holdMs: 20, waits: 500, pause }, (keep) => write(key, round, keep));
    slow = 1;
    let r = await ask();
    while (r.kind === 'lost') { lost++; r = await ask(); }
    told.push(r.value ?? r.kind);
  } else if ((await main.queryObjects('SELECT answer FROM once WHERE key = $1', [key])).length === 0) {
    await write(key, -9, async () => {});
    await main.queryObjects("INSERT INTO once VALUES ($1, '', gen_random_uuid(), now(), '1') ON CONFLICT DO NOTHING", [key]);
  }
}
process.stdout.write(JSON.stringify({ told, lost }));
await main.close(); await tx.close();`);

test('six real processes, four of them killed half way: every key is written once and everybody is told the same', async (t) => {
  await fresh();
  const said = await six('doOnce');
  const rows = await a.queryObjects('SELECT key, count(*) AS times, min(n) AS n FROM writes GROUP BY key');
  assert.equal(rows.length, ROUNDS);
  assert.deepEqual(rows.filter((r) => r['times'] !== '1'), [], 'written twice');
  const answer = new Map(rows.map((r) => [r['key'], Number(r['n'])]));
  const told = said.filter((s) => s !== '').map((s) => JSON.parse(s) as { readonly told: readonly unknown[]; readonly lost: number });
  assert.ok(told.length >= 2 && told.length < 6, `${told.length} of 6 lived to say what they were told; two never die, and somebody has to`);
  t.diagnostic(`${6 - told.length} of 6 died, ${told.reduce((n, p) => n + p.lost, 0)} runs outlived their claim and were rolled back`);
  for (const p of told) assert.deepEqual(p.told, Array.from({ length: ROUNDS }, (_, i) => answer.get(`round-${i}`)));
});

test('the same six processes looking first and saving later write keys twice, so the race above is a real one', async () => {
  await fresh();
  await six('look, then save');
  const [row] = await a.queryObjects('SELECT count(*) AS n FROM (SELECT key FROM writes GROUP BY key HAVING count(*) > 1) AS doubled');
  assert.ok(Number(row?.['n']) > 0);
});
