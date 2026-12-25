// SPDX-License-Identifier: MIT
// Catches: row policies that let through what the proved policy refuses, or refuse what it allows. A real Postgres 16 gets the SQL that `rlsSql`
// writes; then a role without privileges tries every action on every kind of row, and each outcome must be the core's answer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { findPgBin, TempCluster } from '../db/index.ts';
import { must } from '../../test-support/support.ts';
import { ACTIONS, may, policyTable, rlsSql, ROLES, type Action, type Role } from './policy-rls.ts';

const PORT = 54_361;
const bin = must(findPgBin(), 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip');
const cluster = new TempCluster(bin, { port: PORT });
function psql(user: string, sql: string): string[] {
  const { status, stdout, stderr } = spawnSync(join(bin, 'psql'),
    ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-h', cluster.socketDir, '-p', String(PORT), '-U', user, '-d', 'postgres'], { input: sql, encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  return stdout.split('\n').filter((l) => l !== '');
}

/** The actor is `me` of `here`. A row is of this tenant or another one, mine or not, approved or not: eight kinds. */
const KINDS = [0, 1, 2, 3, 4, 5, 6, 7].map((id) => ({ id, sameTenant: id < 4, sameOwner: id % 4 < 2, approved: id % 2 === 0 }));
type Kind = (typeof KINDS)[number];
const tenant = (k: Kind): string => k.sameTenant ? 'here' : 'there', owner = (k: Kind): string => k.sameOwner ? 'me' : 'them';

const RULES = rlsSql({ table: 'things', tenant: 'tenant_id', owner: 'owner_id', approved: 'approved', idType: 'text' });

/**
 * The rules are laid twice, as a migration that runs again would, and `app` owns the table: without FORCE no policy holds an owner.
 * `attempt` does one action as the role `app` and undoes it: true when it did something to the one row. `named`: what the session says it does.
 * `n_*` is the row as the statement leaves it.
 */
const SETUP = `
CREATE ROLE app LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE TABLE things (id int PRIMARY KEY, tenant_id text NOT NULL, owner_id text NOT NULL, approved boolean NOT NULL);
INSERT INTO things VALUES ${KINDS.map((k) => `(${k.id}, '${tenant(k)}', '${owner(k)}', ${k.approved})`).join(', ')};
${RULES}${RULES}ALTER TABLE things OWNER TO app;
CREATE TABLE tries (n int, role text, command text, named text, row_id int, n_tenant text, n_owner text, n_approved boolean);
GRANT SELECT, INSERT, UPDATE, DELETE ON things, tries TO app;
CREATE FUNCTION attempt(role text, command text, named text, row_id int, n_tenant text, n_owner text, n_approved boolean) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  PERFORM set_config('app.role', role, true), set_config('app.action', named, true);
  PERFORM set_config('app.tenant', 'here', true), set_config('app.actor', 'me', true);
  BEGIN
    CASE command
      WHEN 'SELECT' THEN PERFORM 1 FROM things WHERE id = row_id;
      WHEN 'INSERT' THEN INSERT INTO things VALUES (100, n_tenant, n_owner, n_approved);
      WHEN 'UPDATE' THEN UPDATE things SET tenant_id = n_tenant, owner_id = n_owner, approved = n_approved WHERE id = row_id;
      WHEN 'DELETE' THEN DELETE FROM things WHERE id = row_id;
    END CASE;
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE EXCEPTION USING ERRCODE = 'ZZ001', MESSAGE = n::text;
  EXCEPTION
    WHEN insufficient_privilege THEN RETURN false;
    WHEN SQLSTATE 'ZZ001' THEN RETURN SQLERRM = '1';
  END;
END $$;
`;
interface Try { readonly role: Role; readonly command: string; readonly named: Action | ''; readonly row: Kind; readonly to: Kind }
function attempts(tries: readonly Try[]): boolean[] {
  const lines = tries.map((t, i) => [i, t.role, t.command, t.named, t.row.id, tenant(t.to), owner(t.to), t.to.approved].join('\t'));
  const said = psql('app', ['BEGIN;', 'COPY tries FROM STDIN;', ...lines, '\\.',
    'SELECT attempt(role, command, named, row_id, n_tenant, n_owner, n_approved) FROM tries ORDER BY n;', 'ROLLBACK;'].join('\n'));
  assert.equal(said.length, tries.length);
  return said.map((s) => s === 't');
}
const COMMAND: Record<Action, string> = { read: 'SELECT', create: 'INSERT', update: 'UPDATE', delete: 'DELETE', approve: 'UPDATE', pay: 'UPDATE' };
const like = (row: Kind, approved: boolean): Kind => must(KINDS.find((k) => k.id === row.id - row.id % 2 + (approved ? 0 : 1)));

before(() => { cluster.start(); psql('postgres', SETUP); });
after(() => { cluster.stop(); });

test('Postgres and the proved policy agree on every row of the table', () => {
  const rows = policyTable();
  const tries = rows.map((r): Try => {
    const row = must(KINDS.find((k) => k.sameTenant === r.sameTenant && k.sameOwner === r.sameOwner && k.approved === r.approved));
    return { role: r.role, command: COMMAND[r.action], named: r.action, row, to: r.action === 'approve' ? like(row, true) : row };
  });
  const said = attempts(tries);
  assert.equal(said.length, 240);
  assert.deepEqual(rows.map((r, i) => ({ ...r, allowed: said[i] })), rows);
});

test('no statement turns a row into one that its action may not leave, whatever the session says it does', () => {
  const tries = ROLES.flatMap((role) => (['', ...ACTIONS] as const).flatMap((named) =>
    KINDS.flatMap((row) => KINDS.map((to): Try => ({ role, command: 'UPDATE', named, row, to })))));
  const allowed = (t: Try): boolean => {
    const { role, named: action } = t;
    if (action !== 'update' && action !== 'approve' && action !== 'pay') return false;
    const ok = (k: Kind): boolean => may({ role, action, actor: 'me', owner: owner(k), home: 'here', tenant: tenant(k), approved: k.approved });
    return ok(t.row) && (action === 'approve' ? t.to.approved && ok(like(t.to, false)) : ok(t.to));
  };
  const said = attempts(tries);
  assert.equal(said.length, 2240);
  assert.deepEqual(tries.filter((t, i) => said[i] !== allowed(t)), []);
  const selfServed = tries.filter((t, i) => said[i] === true && t.row.sameOwner && (!t.to.sameOwner || t.to.approved));
  assert.deepEqual(selfServed, [], 'nobody gives their own row away or approves it');
});

test('a session that does not say who it is reaches nothing', () => {
  assert.deepEqual(psql('app', `SELECT count(*) FROM things;
    SET app.role = 'admin'; SET app.actor = 'me'; SELECT count(*) FROM things;
    SET app.tenant = ''; SELECT count(*) FROM things;
    SET app.tenant = 'here'; SELECT count(*) FROM things;`), ['0', '0', '0', '4']);
});
