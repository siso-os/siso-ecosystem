// The same table and statements on a real PostgreSQL, as a role that owns nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertNotSuperuser, PgConn, TemplatePool } from '../../../db/index.ts';
import { createUsage } from './usage.ts';
import type { UsageDb } from './usage.ts';

const SETUP = `${readFileSync(new URL('usage.sql', import.meta.url), 'utf8')}
  create role app_user login; grant select, insert, delete on usage_event to app_user;`;
const DAY = 86_400_000, NOW = Date.UTC(2026, 0, 31, 12);

test('PostgreSQL keeps, adds up and reads the same, also when two servers tidy at once', async (t) => {
  const pool = TemplatePool.start({ template_usage: SETUP });
  t.after(() => { pool.close(); });
  const database = pool.clone('template_usage');
  const connect = (): Promise<PgConn> => PgConn.connect({ socketDir: pool.root, port: 5432, database, user: 'app_user' });
  const conns = [await connect(), await connect()];
  t.after(async () => { for (const c of conns) await c.close(); });
  let now = NOW;
  const [one, two] = conns.map((c) => {
    const db: UsageDb = { query: (sql, values) => c.queryObjects(sql, values.map((v) => (v === null ? null : String(v)))) };
    return createUsage(db, {
      apps: { office: { pages: ['/orders', '/never'] } }, who: () => null, mayRead: () => false, now: () => now,
      people: () => [{ id: 'p1', name: 'Olive Stone' }],
    });
  });
  assert.ok(one && two && conns[0]);
  const conn = conns[0];
  await assertNotSuperuser(async () => (await conn.query('show is_superuser')).rows[0]?.[0] ?? '');
  const event = (n: number, more: Record<string, string>): Record<string, unknown> =>
    ({ id: String(n).padStart(32, '0'), page: '/orders', at: NOW - n, ...more });
  const events = [event(1, { kind: 'page' }), event(2, { kind: 'page' }), event(3, { kind: 'press', control: 'Save' })];
  const message = { app: 'office', width: 'phone', events };
  assert.equal(await one.record({ id: 'p1', role: 'owner' }, message), 3);
  await two.record({ id: 'p1', role: 'owner' }, message);
  now += 91 * DAY;
  await Promise.all([one.tidy(), two.tidy()]);
  await one.tidy();
  assert.deepEqual((await conn.query('select kind, times, daily from usage_event order by kind')).rows, [['page', '2', '1'], ['press', '1', '1']]);
  const s = await two.summary('', { days: 100, who: 'olive', role: 'owner', app: 'office' });
  assert.deepEqual([s.views, s.presses, s.people, s.unused, s.byPerson[0]?.name], [2, 1, 1, [{ app: 'office', page: '/never' }], 'Olive Stone']);
});
