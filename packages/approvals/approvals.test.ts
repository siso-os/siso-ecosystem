// The rules on node:sqlite, in memory. The same cases run on PostgreSQL through APPROVAL_CASES.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { createApprovals, runAsync, runSync, sqlite } from './approvals.ts';
import type { Ask, Row, Steps } from './approvals.ts';
import { APPROVAL_CASES } from './approvals.cases.ts';
import type { Bench } from './approvals.cases.ts';

const RULES = readFileSync(new URL('approvals.sqlite.sql', import.meta.url), 'utf8');
function open(): { db: DatabaseSync; bench: Bench } {
  const db = new DatabaseSync(':memory:');
  db.exec(RULES);
  const bench: Bench = {
    run: <T>(steps: Steps<T>) => new Promise<T>((resolve) => { resolve(runSync(steps, sqlite(db))); }),
    sql: (statement, params = []) => new Promise<readonly Row[]>((resolve) => { resolve(sqlite(db)(statement, params)); }),
  };
  return { db, bench };
}

describe('approvals on SQLite', () => {
  for (const c of APPROVAL_CASES) test(c.name, async () => { await assert.doesNotReject(c.check(open().bench)); });

  const ask: Ask = { scope: 's', kind: 'post', subject: 'p-1', body: 'hello' };
  const approvals = createApprovals({ needs: () => 1, mayApprove: () => true, ttlMs: 60_000 });

  test('running the rules again keeps the history and the rules', () => {
    const { db } = open();
    const p = runSync(approvals.propose(ask, { id: 'agent', human: false }), sqlite(db));
    db.exec(RULES);
    assert.equal(runSync(approvals.read('s', p.id), sqlite(db)).state, 'waiting');
    assert.throws(() => db.exec('delete from approval_proposal'), /APPROVAL_FIXED/);
  });

  test('mayApprove can ask the database, and both runners give the same answer', async () => {
    const { db } = open();
    db.exec("create table boss (id text); insert into boss values ('ann')");
    function* mayApprove(person: string): Steps<boolean> { return (yield { sql: 'select 1 from boss where id = $1', params: [person] }).length > 0; }
    const asked = createApprovals({ needs: () => 1, ttlMs: 60_000, mayApprove });
    const p = runSync(asked.propose(ask, { id: 'agent', human: false }), sqlite(db));
    const by = (id: string) => asked.decide({ scope: 's', id: p.id, digest: p.digest, by: { id, human: true }, verdict: 'approve' });
    assert.throws(() => runSync(by('bob'), sqlite(db)), { code: 'APPROVAL_NOT_ALLOWED' });
    const query = sqlite(db);
    assert.equal((await runAsync(by('ann'), (sql, params) => Promise.resolve(query(sql, params)))).state, 'approved');
  });

  test('a driver error that is not a rule passes through untouched', async () => {
    const lost = new Error('connection lost');
    await assert.rejects(runAsync(approvals.read('s', 'x'), () => Promise.reject(lost)), (e) => e === lost);
    assert.throws(() => runSync(approvals.read('s', 'x'), () => { throw lost; }), (e) => e === lost);
  });
});
