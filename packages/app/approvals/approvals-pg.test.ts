// The rules on a real PostgreSQL, as a role that can only read and add rows: every case, then two connections at once.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { assertNotSuperuser, PgConn, TemplatePool } from '../../db/index.ts';
import { createApprovals, runAsync } from './approvals.ts';
import type { Actor, Ask, Proposal, Query, Row, Steps } from './approvals.ts';
import { APPROVAL_CASES } from './approvals.test.ts';
import type { Bench } from './approvals.test.ts';

const RULES = readFileSync(new URL('approvals.pg.sql', import.meta.url), 'utf8');
const TABLES = 'app.approval_proposal, app.approval_decision, app.approval_start, app.approval_finish';
const SETUP = `create schema app; set search_path = app; ${RULES}
  create role app_user login; create role agent_user login;
  grant usage on schema app to app_user, agent_user;
  grant select, insert on ${TABLES} to app_user; grant select on app.approval_state to app_user, agent_user;
  grant select, insert on app.approval_proposal, app.approval_start, app.approval_finish to agent_user; grant select on app.approval_decision to agent_user;`;

const agent: Actor = { id: 'agent-1', human: false };
const ann: Actor = { id: 'ann', human: true };
const approvals = createApprovals({ needs: () => 1, mayApprove: () => true, ttlMs: 60_000 });
const ask = (subject: string, body = 'v1'): Ask => ({ scope: 'shop', kind: 'refund', subject, amountMinor: 5_00, currency: 'USD', body });
const yes = (p: Proposal): Steps<Proposal> => approvals.decide({ scope: 'shop', id: p.id, digest: p.digest, by: ann, verdict: 'approve' });
const bob: Actor = { id: 'bob', human: true };
const no = (p: Proposal): Steps<Proposal> => approvals.decide({ scope: 'shop', id: p.id, digest: p.digest, by: bob, verdict: 'reject', reason: 'no' });

describe('approvals on PostgreSQL', () => {
  let pool: TemplatePool;
  let db: string;
  const open: PgConn[] = [];
  const connect = async (user: string): Promise<PgConn> => {
    const c = await PgConn.connect({ socketDir: pool.root, port: 5432, database: db, user });
    open.push(c);
    await c.query('set search_path = app');
    return c;
  };
  const rowsOf = (c: PgConn, sql: string, params: Query['params'] = []): Promise<readonly Row[]> =>
    c.queryObjects(sql, params.map((p) => (p === null ? null : String(p))));
  const steps = <T>(c: PgConn, s: Steps<T>): Promise<T> => runAsync(s, (sql, params) => rowsOf(c, sql, params));
  const commit = async <T>(c: PgConn, s: Steps<T>): Promise<T> => {
    await c.query('begin');
    try { const out = await steps(c, s); await c.query('commit'); return out; } catch (e) { await c.query('rollback'); throw e; }
  };
  let root: PgConn; let one: PgConn; let two: PgConn;
  before(async () => {
    pool = TemplatePool.start({ template_approvals: SETUP });
    db = pool.clone('template_approvals');
    [root, one, two] = await Promise.all([connect('postgres'), connect('app_user'), connect('app_user')]);
    await assertNotSuperuser(async () => (await one.query('show is_superuser')).rows[0]?.[0] ?? '');
  });
  after(async () => {
    await open.reduce((before, c) => before.then(() => c.close()), Promise.resolve());
    pool.close();
  });
  const approved = async (subject: string): Promise<Proposal> => commit(one, yes(await commit(one, approvals.propose(ask(subject), agent))));
  /** Holds `first` uncommitted on one connection until `second` is waiting for it on the other, then lets both finish. */
  const race = async (first: Steps<unknown>, second: Steps<unknown>): Promise<unknown> => {
    const pid = (await two.query('select pg_backend_pid()')).rows[0]?.[0] ?? '';
    await one.query('begin');
    await steps(one, first);
    const said: unknown[] = [];
    const late = commit(two, second).then(() => said.push('went through'), (e: unknown) => said.push(e instanceof Error && 'code' in e ? e.code : e));
    const waits = 'select 1 from pg_locks where pid = $1 and not granted';
    while (said.length === 0 && (await rowsOf(root, waits, [pid])).length === 0) { /* until it waits, or did not have to: then the outcome is wrong */ }
    await one.query('commit');
    await late;
    return said[0];
  };

  describe('every case, as a role that can only read and add', () => {
    const bench: Bench = {
      run: (s) => commit(one, s),
      sql: (statement, params) => rowsOf(one, statement, params),
    };
    for (const c of APPROVAL_CASES) test(c.name, () => c.check(bench));
  });

  test('two starts at once: one goes, the other is told, and its retry gets the first answer', async () => {
    const p = await approved('double');
    assert.equal(await race(approvals.start(ask('double'), agent), approvals.start(ask('double'), agent)), 'APPROVAL_NOT_READY');
    await commit(one, approvals.finish('shop', p.id, true, { paid: 1 }));
    assert.deepEqual(await commit(two, approvals.start(ask('double'), agent)).then((g) => [g.again, g.proposal.result]), [true, { paid: 1 }]);
  });
  test('a rejection that lands first stops a start that was already on its way', async () => {
    assert.equal(await race(no(await approved('stopped')), approvals.start(ask('stopped'), agent)), 'APPROVAL_NOT_READY');
  });
  test('an edit that lands first stops a start on the old version', async () => {
    await approved('edited');
    assert.equal(await race(approvals.propose(ask('edited', 'v2'), agent), approvals.start(ask('edited'), agent)), 'APPROVAL_NOT_READY');
  });
  test('a start that lands first stops the edit and the late rejection', async () => {
    await approved('gone');
    assert.equal(await race(approvals.start(ask('gone'), agent), approvals.propose(ask('gone', 'v2'), agent)), 'APPROVAL_UNFINISHED');
    const p = await approved('gone-2');
    assert.equal(await race(approvals.start(ask('gone-2'), agent), no(p)), 'APPROVAL_CLOSED');
  });
  test('two first proposals for one thing: the second is told to look again', async () => {
    assert.equal(await race(approvals.propose(ask('new', 'a'), agent), approvals.propose(ask('new', 'b'), agent)), 'APPROVAL_RACE');
  });
  test('a rollback leaves the approval unused', async () => {
    await approved('undone');
    await one.query('begin');
    await steps(one, approvals.start(ask('undone'), agent));
    await one.query('rollback');
    assert.equal((await commit(two, approvals.start(ask('undone'), agent))).again, false);
  });
  test('a transaction with thousands of proposals holds a bounded number of locks, and does not slow down as it goes', async () => {
    await one.query('begin');
    const add = `insert into approval_proposal (id, scope, kind, subject, version, digest, body, proposer, proposer_human, needs, ttl_ms)
      select 'bulk-' || i, 'bulk', 'k', 'x' || i, 1, repeat('a', 64), 'null', 'agent-1', 0, 1, 60000 from generate_series(1, 4000) i`;
    await one.query(add);
    const held = await one.query("select count(*) from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'");
    const reads = await one.query(`select coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)
      from pg_stat_xact_user_tables where relname = 'approval_proposal'`);
    await one.query('rollback');
    assert.ok(Number(held.rows[0]?.[0]) <= 1024, `${held.rows[0]?.[0]} locks`);
    assert.ok(Number(reads.rows[0]?.[0]) < 100_000, `${reads.rows[0]?.[0]} rows read`);
  });
  test('a repeatable-read transaction, which could miss a late rejection, is refused', async () => {
    await approved('old-view');
    await one.query('begin isolation level repeatable read');
    await assert.rejects(steps(one, approvals.start(ask('old-view'), agent)), { code: 'APPROVAL_ISOLATION' });
    await one.query('rollback');
  });
  test("a role's own temporary approval_state does not fool the rules", async () => {
    const p = await commit(one, approvals.propose(ask('shadow'), agent));
    await two.query(`create temporary table approval_state as select '${p.id}'::text as id, 'approved'::text as state`);
    await assert.rejects(rowsOf(two, "insert into app.approval_start (scope, proposal_id, actor) values ('shop', $1, 'x')", [p.id]), /APPROVAL_NOT_READY/);
    await two.query('drop table pg_temp.approval_state');
  });
  test("an agent's role can propose and start but not decide", async () => {
    const hands = await connect('agent_user');
    const p = await commit(hands, approvals.propose(ask('hands'), agent));
    await assert.rejects(commit(hands, yes(p)), /permission denied/);
    await commit(one, yes(p));
    assert.equal((await commit(hands, approvals.start(ask('hands'), agent))).again, false);
  });
  test('row-level security on scope holds through the view and the rules', async () => {
    const p = await commit(one, approvals.propose(ask('fenced'), agent));
    await root.query(TABLES.split(', ').map((t) => `alter table ${t} enable row level security;
      create policy tenant on ${t} using (scope = current_setting('app.scope', true)) with check (scope = current_setting('app.scope', true))`).join(';'));
    const seen = async (scope: string): Promise<number> => {
      await one.query(`set app.scope = '${scope}'`);
      return (await rowsOf(one, 'select id from approval_state where id = $1', [p.id])).length;
    };
    assert.deepEqual([await seen('shop'), await seen('rival')], [1, 0]);
    const foreign = "insert into approval_decision (scope, proposal_id, actor, actor_human, verdict) values ('rival', $1, 'eve', 1, 'approve')";
    await assert.rejects(rowsOf(one, foreign, [p.id]), /APPROVAL_UNKNOWN/);
    await one.query("set app.scope = 'shop'");
    assert.equal((await commit(one, yes(p))).state, 'approved');
    await root.query(TABLES.split(', ').map((t) => `alter table ${t} disable row level security`).join(';'));
  });
  test('the rules survive replica mode, and running the file again keeps rules and history', async () => {
    const p = await approved('kept');
    await root.query('set session_replication_role = replica');
    await assert.rejects(root.query('truncate approval_finish'), /APPROVAL_FIXED/);
    await root.query('set session_replication_role = origin');
    await root.query(RULES);
    assert.equal((await commit(one, approvals.read('shop', p.id))).state, 'approved');
    await assert.rejects(root.query('delete from approval_decision'), /APPROVAL_FIXED/);
  });
});
