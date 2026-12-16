// The PgQuery port is answered with rows shaped like Postgres text-protocol output (`pg_roles` flags as 't'/'f',
// `is_superuser` as 'on'/'off') for a bootstrap superuser and a least-privilege app role. The gate never imports a
// driver; any client that returns rows fits the port.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  IDENTITY_SQL,
  ROLE_FLAGS,
  ROLE_FLAGS_SQL,
  assertLeastPrivilege,
  checkConnection,
  judgeRole,
  pgBool,
  scanHarnessSources,
} from './non-superuser-pg-gate.ts';
import type { PgQuery } from './non-superuser-pg-gate.ts';
import { codes } from './test-util.ts';

interface Catalog {
  readonly role: string;
  readonly superuserSession: string;
  readonly flags: Readonly<Record<string, string>>;
}

function port(catalog: Catalog | undefined): PgQuery {
  return async (sql) => {
    if (catalog === undefined) return [];
    if (sql === IDENTITY_SQL) return [{ login_name: catalog.role, is_superuser: catalog.superuserSession }];
    if (sql === ROLE_FLAGS_SQL) return [catalog.flags];
    throw new Error(`unexpected sql: ${sql}`);
  };
}

const appRole: Catalog = {
  role: 'app_writer',
  superuserSession: 'off',
  flags: { rolsuper: 'f', rolbypassrls: 'f', rolcreatedb: 'f', rolcreaterole: 'f', rolreplication: 'f' },
};
const bootstrap: Catalog = {
  role: 'postgres',
  superuserSession: 'on',
  flags: { rolsuper: 't', rolbypassrls: 't', rolcreatedb: 't', rolcreaterole: 't', rolreplication: 't' },
};

describe('non-superuser-pg-gate', () => {
  test('the flags query selects exactly ROLE_FLAGS', () => {
    const columns = /^SELECT (.+?) FROM /.exec(ROLE_FLAGS_SQL)?.[1]?.split(', ');
    assert.deepEqual(columns, [...ROLE_FLAGS]);
  });

  test('pgBool normalizes every rendering Postgres drivers use', () => {
    for (const yes of [true, 't', 'true', 'on', 'ON', 'yes', '1', 1]) assert.equal(pgBool(yes), true, String(yes));
    for (const no of [false, 'f', 'false', 'off', '', null, 0]) assert.equal(pgBool(no), false, String(no));
  });

  test('passes a least-privilege app role', async () => {
    const r = await checkConnection(port(appRole));
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), []);
    await assertLeastPrivilege(port(appRole));
  });

  test('refuses the bootstrap superuser with every flag named (planted fault)', async () => {
    const r = await checkConnection(port(bootstrap));
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), [
      'FLAG_ROLBYPASSRLS', 'FLAG_ROLCREATEDB', 'FLAG_ROLCREATEROLE', 'FLAG_ROLREPLICATION', 'FLAG_ROLSUPER',
      'FORBIDDEN_ROLE', 'IS_SUPERUSER',
    ]);
    await assert.rejects(assertLeastPrivilege(port(bootstrap)), /IS_SUPERUSER/);
  });

  test('a non-superuser that can bypass row-level security is still refused', async () => {
    const leaky: Catalog = { ...appRole, flags: { ...appRole.flags, rolbypassrls: 'true' } };
    assert.deepEqual(codes(await checkConnection(port(leaky))), ['FLAG_ROLBYPASSRLS']);
  });

  test('a flag can be allowed with a reason, but rolsuper never', () => {
    const migrator = { login: 'migrator', superuserSession: false, flags: { rolcreaterole: true, rolsuper: false } };
    assert.equal(judgeRole(migrator, { allowFlags: { rolcreaterole: 'migration runner provisions app roles' } }).ok, true);
    assert.equal(judgeRole(migrator, { allowFlags: { rolcreaterole: 'x' } }).ok, false);
    const sup = { login: 'migrator', superuserSession: false, flags: { rolsuper: true } };
    assert.deepEqual(codes(judgeRole(sup, { allowFlags: { rolsuper: 'we really need this one' } })), ['FLAG_ROLSUPER']);
  });

  test('fails closed when the catalog returns no row', async () => {
    await assert.rejects(checkConnection(port(undefined)), /cannot prove least privilege/);
    assert.deepEqual(codes(judgeRole({ login: '', superuserSession: false, flags: {} })), ['ROLE_UNKNOWN']);
  });

  test('static pass flags superuser URLs, -U postgres, trust auth and promotions; honours the exemption marker', () => {
    const tree = new Map<string, string>([
      ['harness/a.ts', "const url = 'postgres://postgres:pw@127.0.0.1:5432/db';"],
      ['harness/b.sh', 'psql -U postgres -c "select 1"\ninitdb --auth=trust -D data'],
      ['harness/c.ts', "const cfg = { user: 'postgres' };\nawait q('ALTER ROLE app WITH SUPERUSER');"],
      ['harness/d.ts', "const cfg = { user: 'postgres' }; // pg-guard-ok: bootstrap only, drops to app role"],
      ['harness/clean.ts', "const url = 'postgres://app_writer@127.0.0.1:5432/db';"],
    ]);
    const r = scanHarnessSources(tree);
    assert.deepEqual(codes(r), ['FLAG_SUPERUSER', 'KV_SUPERUSER', 'SET_ROLE_SUPER', 'TRUST_AUTH', 'URL_SUPERUSER']);
    assert.ok(r.findings.every((f) => !f.subject.startsWith('harness/d.ts') && !f.subject.startsWith('harness/clean.ts')));
  });
});
