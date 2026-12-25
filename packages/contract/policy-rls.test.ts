// SPDX-License-Identifier: MIT
// Catches: a policy that is not the proved one. policy-rls-core/ holds the rule in Rattle: nobody reaches another tenant's row, approves or pays
// their own, or changes anything without that capability. policy-rls.wasm is the same source for every machine: here it answers as the proved
// program does, and the SQL is written out of its answers. policy-rls-postgres.test.ts holds that SQL to them in a real Postgres.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { InvariantError } from './assert.ts';
import { ACTIONS, askPolicyCore, may, policyTable, rlsSql, type Access, type RlsTable } from './policy-rls.ts';

/** sha256 of the proved program's answers to EVERY. Where it runs (Linux x64) it is asked again. */
const PROVED = '4d814c95400c4d6acad3c755e4a540d011d21c680ef7d74158a366fc9661510c';
const CORE = join(import.meta.dirname, '../formal/policy-rls-core');
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(CORE, 'policy-rls-linux-x64') : null;
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT;

/** Every role and action, two of each that do not exist, and every way in which three ids of each kind are the same or not. */
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const EVERY = Uint8Array.from(upTo(7).flatMap((role) => upTo(8).flatMap((action) => upTo(81).flatMap((ids) => [0, 1].flatMap((approved) =>
  [role, action, ids % 3, Math.floor(ids / 3) % 3, Math.floor(ids / 9) % 3, Math.floor(ids / 27), approved])))));
const digest = (said: Uint8Array): string => createHash('sha256').update(said).digest('hex');

/** What policy-rls.wasm answers. Where the proved program runs, it has to give the same answers. */
export function askedAsProved(questions: Uint8Array): Uint8Array {
  const ours = askPolicyCore(questions);
  assert.equal(ours.length, questions.length / 7);
  if (PROGRAM !== null) {
    const { status, stdout, error } = spawnSync(PROGRAM, { input: questions });
    assert.equal(error, undefined);
    assert.equal(status, 0);
    assert.deepEqual(new Uint8Array(stdout), ours);
  }
  return ours;
}

test('the policy that every machine runs answers as the proved program, to every question', () => {
  assert.equal(EVERY.length, 9072 * 7);
  assert.equal(digest(askedAsProved(EVERY)), PROVED);
  assert.ok(statSync(join(CORE, 'policy-rls.wasm')).size < 20_000);
});

test('the table: who may do what, and nothing else', () => {
  const table = policyTable(), allowed = table.filter((r) => r.allowed);
  assert.equal(table.length, 240);
  assert.deepEqual(allowed.filter((r) => !r.sameTenant || (r.sameOwner && (r.action === 'approve' || r.action === 'pay'))), []);
  assert.deepEqual([...new Set(allowed.map((r) => `${r.role} ${r.action}`))], [
    'reader read', 'writer read', 'writer create', 'writer update', 'writer delete', 'approver read', 'approver approve', 'payer read', 'payer pay',
    'admin read', 'admin create', 'admin update', 'admin delete', 'admin approve', 'admin pay',
  ]);
  assert.equal(allowed.length, 5 * 4 + 2 * 3 + 2 + 2);
});

test('an id is compared as it is, and an empty one is nobody', () => {
  const pay: Access = { role: 'payer', action: 'pay', actor: 'ann', owner: 'bob', home: 't1', tenant: 't1', approved: true };
  assert.equal(may(pay), true);
  assert.equal(may({ ...pay, owner: 'ann' }), false);
  assert.equal(may({ ...pay, tenant: 't2' }), false);
  assert.equal(may({ ...pay, approved: false }), false);
  assert.equal(may({ ...pay, actor: '' }), false);
  assert.equal(may({ ...pay, home: '', tenant: '' }), false);
});

test('a role or an action that does not exist is refused, and is not taken for the first of the list', () => {
  const read: Access = { role: 'reader', action: 'read', actor: 'ann', owner: 'bob', home: 't1', tenant: 't1', approved: false };
  assert.equal(may(read), true);
  for (const name of ['root', '', 'Reader', 'constructor']) {
    assert.equal(may(Object.assign({ ...read }, { role: name })), false, name);
    assert.equal(may(Object.assign({ ...read }, { action: name })), false, name);
  }
});

const INVOICES: RlsTable = { table: 'invoices', tenant: 'tenant_id', owner: 'owner_id', approved: 'approved', idType: 'uuid' };
test('the SQL is the same each time, one policy for an action, and a name cannot carry SQL', () => {
  const sql = rlsSql(INVOICES);
  assert.equal(sql, rlsSql(INVOICES));
  assert.equal(sql.match(/^CREATE POLICY /gm)?.length, ACTIONS.length);
  const says = (name: string): string => `NULLIF(current_setting('app.${name}', true), '')`;
  const who = `${says('action')} = 'approve' AND ${says('role')} IN ('approver', 'admin')`
    + ` AND "tenant_id" = ${says('tenant')}::uuid AND "owner_id" <> ${says('actor')}::uuid`;
  const approve = `CREATE POLICY "policy_approve" ON "invoices" FOR UPDATE\n  USING (${who} AND NOT "approved")\n  WITH CHECK (${who} AND "approved");`;
  assert.ok(sql.includes(approve), sql);
  assert.throws(() => rlsSql({ ...INVOICES, table: 'x"; DROP TABLE y; --' }), InvariantError);
  assert.throws(() => rlsSql({ ...INVOICES, owner: '' }), InvariantError);
});

const collect = (): void => { setFlagsFromString('--expose_gc'); runInNewContext('gc(); gc()'); };

test('a server that asks for months does not keep every answer in memory', () => {
  const asked = new Uint8Array(7 * 1024 * 1024);
  collect();
  const start = process.memoryUsage().external;
  for (let k = 0; k < 120; k++) askPolicyCore(asked);
  collect();
  const grown = Math.round((process.memoryUsage().external - start) / 1024 / 1024);
  assert.ok(grown < 80, `120 answers of 1 MB, and ${grown} MB more in use`);
});
