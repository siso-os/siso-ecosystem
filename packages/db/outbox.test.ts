import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { must } from '../../test-support/support.ts';
import { mapBounded } from '../contract/contract.api.ts';
import { findPgBin, TempCluster } from './index.ts';
import {
  ackOutbox, claimOutboxBatch, enqueueOutbox, nackOutbox, outboxTableSql, withTenantTx, type NewOutboxEvent, type OutboxEvent,
} from './outbox.ts';
import { inTransaction, PgPool, PgServerError, type PgConnection } from './pg-client.ts';

test('a table name that is not a plain name is refused before it reaches a statement', async () => {
  const never = { txStatus: 'T' as const, query: () => Promise.reject(new Error('a statement was sent')) };
  const table = 'outbox; DROP TABLE users';
  assert.throws(() => outboxTableSql(table), /not a plain table name/);
  await assert.rejects(enqueueOutbox(never, { tenantId: 'a', topic: 't', payload: 1 }, { table }), /not a plain table name/);
  await assert.rejects(claimOutboxBatch(never, { table }), /not a plain table name/);
  await assert.rejects(claimOutboxBatch(never, { limit: 0 }), /limit must be/);
  assert.throws(() => withTenantTx(never, ' ', () => Promise.resolve(1)), /needs a tenant/);
});

describe('the outbox on real PostgreSQL 16', () => {
  const pg = new TempCluster(must(findPgBin()));
  let owner: PgPool, app: PgPool;
  before(async () => {
    pg.start();
    const at = { socketDir: pg.socketDir, port: pg.port, database: 'postgres' };
    owner = new PgPool({ ...at, user: 'postgres' }, { max: 4 });
    await pg.open('postgres').exec(`${outboxTableSql()};
      CREATE ROLE app LOGIN;
      CREATE TABLE note (id int PRIMARY KEY, tenant_id text NOT NULL DEFAULT current_setting('app.tenant_id'), body text);
      ALTER TABLE note ENABLE ROW LEVEL SECURITY;
      CREATE POLICY one_tenant ON note USING (tenant_id = current_setting('app.tenant_id', true))
        WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
      GRANT SELECT, INSERT, UPDATE, DELETE ON note, outbox TO app;`);
    app = new PgPool({ ...at, user: 'app' }, { max: 1 });
  });
  after(async () => { await Promise.all([owner.end(), app.end()]); pg.stop(); });

  const fresh = async (...events: readonly Partial<NewOutboxEvent>[]): Promise<(string | null)[]> => {
    await owner.query('TRUNCATE outbox');
    return owner.transaction(async (c) => {
      const ids: (string | null)[] = [];
      for (const e of events) ids.push(await enqueueOutbox(c, { tenantId: 'acme', topic: 'mail', payload: { to: 'x' }, ...e }));
      return ids;
    });
  };
  const only = (events: readonly OutboxEvent[]): OutboxEvent => { assert.equal(events.length, 1); return must(events[0]); };
  const row = async (): Promise<Readonly<Record<string, string | null>>> =>
    must((await owner.query(`SELECT state, attempts, last_error, round(extract(epoch FROM due_at - clock_timestamp()) * 1000) AS wait FROM outbox`)).rows[0]);
  /** Lets the lease or the delay run out without waiting for it. */
  const timePasses = (): Promise<unknown> => owner.query(`UPDATE outbox SET due_at = clock_timestamp() - interval '1 second'`);

  test('an event commits with its change or not at all, and is stored once per key', async () => {
    await fresh();
    await assert.rejects(owner.withClient((c) => enqueueOutbox(c, { tenantId: 'acme', topic: 'mail', payload: 1 })), /inside the transaction/);
    await assert.rejects(owner.transaction(async (c) => {
      await enqueueOutbox(c, { tenantId: 'acme', topic: 'mail', payload: 1 });
      throw new Error('the change failed');
    }), /the change failed/);
    assert.deepEqual((await claimOutboxBatch(owner)).events, []);
    const ids = await fresh({ dedupeKey: 'k' }, { dedupeKey: 'k' }, { dedupeKey: 'k', tenantId: 'other' }, {}, {});
    assert.deepEqual(ids.map((id) => id !== null), [true, false, true, true, true]);
    await assert.rejects(fresh({ payload: undefined }), /not JSON/);
  });

  test('two workers never hold the same event, and neither waits for the other', async () => {
    const ids = await fresh(...Array.from({ length: 6 }, (_, i) => ({ payload: { i, text: `'"\\ü` } })));
    await owner.transaction(async (one) => {
      const a = await claimOutboxBatch(one, { limit: 4 });
      // `one` has not committed, so its four rows are locked: a claim without SKIP LOCKED would hang here.
      const b = await claimOutboxBatch(owner, { limit: 4 });
      assert.deepEqual([...a.events, ...b.events].map((e) => e.id), ids);
      assert.deepEqual(must(a.events[0]).payload, { i: 0, text: `'"\\ü` });
    });
    assert.deepEqual((await claimOutboxBatch(owner)).events, []);
    await fresh(...Array.from({ length: 60 }, () => ({})));
    const batches = await mapBounded(Array.from({ length: 12 }, (_, i) => i), 12, () => claimOutboxBatch(owner, { limit: 5 }));
    const claimed = batches.flatMap((b) => b.events.map((e) => e.id));
    assert.equal(new Set(claimed).size, claimed.length);
  });

  test('an event is not claimed before it is due', async () => {
    await fresh({ delayMs: 3_600_000 });
    assert.deepEqual((await claimOutboxBatch(owner)).events, []);
    await timePasses();
    assert.equal((await claimOutboxBatch(owner)).events.length, 1);
  });

  test('ack settles an event once; a worker that lost its claim cannot settle it', async () => {
    await fresh({});
    const slow = only((await claimOutboxBatch(owner)).events);
    await timePasses();
    const quick = only((await claimOutboxBatch(owner)).events);
    assert.deepEqual([quick.id, slow.attempt, quick.attempt], [slow.id, 1, 2], 'the stuck claim was handed on');
    assert.equal(await ackOutbox(owner, slow), false);
    assert.equal(await nackOutbox(owner, slow, { error: 'late' }), 'lost');
    assert.equal(await ackOutbox(owner, quick), true);
    assert.equal(await ackOutbox(owner, quick), false);
    assert.equal((await row())['state'], 'done');
    await timePasses();
    assert.deepEqual(await claimOutboxBatch(owner), { events: [], dead: [] });
  });

  test('each failure doubles the wait up to a ceiling, and the last one sets the event aside', async () => {
    await fresh({});
    const token = ['ghp', 'a1B2c3D4e5'.repeat(4).slice(0, 36)].join('_');
    const waits: number[] = [], said: string[] = [];
    for (let i = 0; i < 5; i++) {
      const event = only((await claimOutboxBatch(owner, { maxAttempts: 5 })).events);
      said.push(await nackOutbox(owner, event, { error: `refused\0 ${token}`, maxAttempts: 5, baseMs: 100_000, capMs: 500_000 }));
      waits.push(Math.round(Number((await row())['wait']) / 100_000));
      await timePasses();
    }
    assert.deepEqual(said, ['retry', 'retry', 'retry', 'retry', 'dead']);
    assert.deepEqual(waits.slice(0, 4), [1, 2, 4, 5]);
    const last = await row();
    assert.deepEqual([last['state'], last['attempts']], ['dead', '5']);
    assert.equal(last['last_error'], 'refused [redacted]');
    assert.deepEqual((await claimOutboxBatch(owner)).events, []);

    await fresh({});
    const event = only((await claimOutboxBatch(owner)).events);
    await nackOutbox(owner, event, { error: 'busy', baseMs: 1, retryAfterMs: 900_000 });
    assert.equal(Math.round(Number((await row())['wait']) / 100_000), 9);
  });

  test('an event that kills every worker is set aside without ever being answered', async () => {
    const [id] = await fresh({});
    for (let i = 0; i < 2; i++) { assert.equal((await claimOutboxBatch(owner, { maxAttempts: 2 })).events.length, 1); await timePasses(); }
    assert.deepEqual(await claimOutboxBatch(owner, { maxAttempts: 2 }), { events: [], dead: [id] });
    const { state, last_error: why, attempts } = await row();
    assert.deepEqual([state, why, attempts], ['dead', 'the worker never answered', '2']);
  });

  const bodies = async (c: PgConnection): Promise<unknown[]> => (await c.query('SELECT body FROM note ORDER BY id')).rows.map((r) => r['body']);

  test('a tenant transaction sees one tenant, and leaves nothing behind on the connection', async () => {
    const tenants = ['a', 'b'];
    for (const [i, tenant] of tenants.entries()) {
      await app.withClient((c) => withTenantTx(c, tenant, () => c.query('INSERT INTO note (id, body) VALUES ($1, $2)', [i, `of ${tenant}`])));
    }
    assert.deepEqual(await app.withClient((c) => withTenantTx(c, 'a', () => bodies(c))), ['of a']);
    assert.deepEqual(await app.withClient((c) => bodies(c)), [], 'the same connection, afterwards, belongs to nobody');
    await assert.rejects(app.withClient((c) => withTenantTx(c, 'a', () => c.query(`INSERT INTO note VALUES (9, 'b', 'planted')`))), (e: unknown) =>
      e instanceof PgServerError && e.code === '42501');
    assert.deepEqual(await app.withClient((c) => withTenantTx(c, `a' OR '1'='1`, () => bodies(c))), []);
  });

  test('a nested tenant is a savepoint, and the outer tenant is back when it ends', async () => {
    await app.withClient((c) => withTenantTx(c, 'a', async () => {
      assert.deepEqual(await withTenantTx(c, 'b', () => bodies(c)), ['of b']);
      assert.deepEqual(await bodies(c), ['of a'], 'after an inner success');
      await assert.rejects(withTenantTx(c, 'b', async () => {
        await c.query(`UPDATE note SET body = 'changed'`);
        await c.query('SELECT 1/0');
      }), (e: unknown) => e instanceof PgServerError && e.code === '22012');
      assert.deepEqual(await bodies(c), ['of a'], 'after an inner failure');
      await assert.rejects(withTenantTx(c, 'b', () => assert.rejects(c.query('SELECT 1/0'))), (e: unknown) => e instanceof PgServerError && e.code === '25P02');
      await c.query(`UPDATE note SET body = 'mine'`);
    }));
    assert.deepEqual(await app.withClient((c) => withTenantTx(c, 'b', () => bodies(c))), ['of b']);
    assert.deepEqual(await app.withClient((c) => withTenantTx(c, 'a', () => bodies(c))), ['mine']);

    // Planted bug: the same nesting without the restore shows the other tenant's rows, so the assertions above can fail.
    const leaked = await app.withClient((c) => withTenantTx(c, 'a', async () => {
      await inTransaction(c, () => c.query(`SELECT set_config('app.tenant_id', 'b', true)`));
      return bodies(c);
    }));
    assert.deepEqual(leaked, ['of b']);
  });
});
