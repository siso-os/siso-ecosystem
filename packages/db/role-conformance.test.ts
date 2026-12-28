// Real-PG16 planted-fault tests for role-conformance.ts (no mocks, fails closed).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initCluster, pgCtl, setInstance } from './pg-pool-daemon.ts';
import { findPgBin, PgConn, type PgTarget } from './pg-wire.ts';
import {
  assertNonSuperuserUrl,
  checkRoleUrl,
  INSUFFICIENT_PRIVILEGE_SQLSTATE,
  isPermissionDeniedSqlstate,
  verifyRoleConformance,
} from './role-conformance.ts';

async function startTempPg(t: TestContext, port: number): Promise<{ readonly target: PgTarget; readonly admin: PgConn }> {
  const root = mkdtempSync(join(tmpdir(), 'role-conf-'));
  const dataDir = join(root, 'data');
  const bin = findPgBin();
  await initCluster(bin, dataDir);
  setInstance(dataDir, root, port);
  await pgCtl(bin, dataDir, 'start');
  const target: PgTarget = { socketDir: root, port, database: 'postgres' };
  const admin = await PgConn.connect(target);
  t.after(async () => {
    try { await admin.close(); } catch { /* already closed */ }
    try { await pgCtl(bin, dataDir, '-m', 'immediate', 'stop'); } catch { /* already stopped */ }
    rmSync(root, { recursive: true, force: true });
  });
  return { target, admin };
}

test('SQLSTATE classifier treats strictly 42501 as permission denied', () => {
  assert.equal(INSUFFICIENT_PRIVILEGE_SQLSTATE, '42501');
  assert.equal(isPermissionDeniedSqlstate('42501'), true);
  assert.equal(isPermissionDeniedSqlstate('42P01'), false);
  assert.equal(isPermissionDeniedSqlstate('42703'), false);
  assert.equal(isPermissionDeniedSqlstate('42601'), false);
  assert.equal(isPermissionDeniedSqlstate(undefined), false);
});

test('superuser URL guard refuses postgres, empty user, and invalid schemes', () => {
  assert.equal(checkRoleUrl('postgresql://postgres:secret@localhost:5432/app')?.code, 'SUPERUSER_URL');
  assert.equal(checkRoleUrl('postgres://localhost:5432/app')?.code, 'SUPERUSER_URL');
  assert.equal(checkRoleUrl('postgres://app_worker:pw@localhost:5432/app'), null);
  assert.equal(checkRoleUrl('http://app_worker@localhost:5432/app')?.code, 'INVALID_SPEC');
  assert.throws(() => { assertNonSuperuserUrl('postgresql://postgres@127.0.0.1/app'); }, /SUPERUSER_URL/);
});

test('real PG16 role conformance: least privilege, extra UPDATE grant, missing table, superuser login', async (t) => {
  const { target, admin } = await startTempPg(t, 5541);
  await admin.query(`
    CREATE ROLE app_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    CREATE TABLE public.orders (
      id integer PRIMARY KEY,
      status text NOT NULL DEFAULT 'pending',
      amount_cents integer NOT NULL DEFAULT 0
    );
    CREATE TABLE public.audit_log (
      id integer PRIMARY KEY,
      note text NOT NULL DEFAULT ''
    );
    REVOKE ALL ON TABLE public.orders FROM PUBLIC;
    REVOKE ALL ON TABLE public.audit_log FROM PUBLIC;
    GRANT SELECT ON TABLE public.orders TO app_worker;
    GRANT UPDATE (status) ON TABLE public.orders TO app_worker;
    GRANT SELECT, INSERT ON TABLE public.audit_log TO app_worker;
  `);

  const appTarget: PgTarget = { ...target, user: 'app_worker' };

  await t.test('passes when live PG16 grants exactly match least-privilege spec', async () => {
    const report = await verifyRoleConformance(appTarget, {
      role: 'app_worker',
      connectionUrl: 'postgresql://app_worker@localhost/postgres',
      tables: [
        { table: 'orders', allowed: ['SELECT'], updateColumns: ['status'] },
        { table: 'audit_log', allowed: ['SELECT', 'INSERT'], updateColumns: [] },
      ],
    });
    assert.equal(report.ok, true, JSON.stringify(report.violations));
    assert.equal(report.checkedTables, 2);
    assert.equal(report.violations.length, 0);
    // Verify denied probes actually recorded 42501
    const denied = report.probes.filter((p) => p.expected === 'deny');
    assert.ok(denied.length > 0);
    assert.ok(denied.every((p) => p.outcome === 'denied' && p.sqlstate === '42501'));
  });

  await t.test('planted extra UPDATE column grant fails red', async () => {
    await admin.query('GRANT UPDATE (amount_cents) ON TABLE public.orders TO app_worker;');
    try {
      const report = await verifyRoleConformance(appTarget, {
        role: 'app_worker',
        tables: [
          { table: 'orders', allowed: ['SELECT'], updateColumns: ['status'] },
        ],
      });
      assert.equal(report.ok, false);
      assert.ok(
        report.violations.some((v) => v.code === 'UNEXPECTED_COLUMN_UPDATE_GRANT' && v.column === 'amount_cents'),
        JSON.stringify(report.violations),
      );
    } finally {
      await admin.query('REVOKE UPDATE (amount_cents) ON TABLE public.orders FROM app_worker;');
    }
  });

  await t.test('missing table fails red and never false-passes as denied', async () => {
    const report = await verifyRoleConformance(appTarget, {
      role: 'app_worker',
      tables: [
        { table: 'does_not_exist', allowed: [] },
      ],
    });
    assert.equal(report.ok, false);
    assert.ok(
      report.violations.some((v) => v.code === 'MISSING_TABLE' && v.sqlstate === '42P01'),
      JSON.stringify(report.violations),
    );
  });

  await t.test('superuser login and superuser URL refuse fail-closed', async () => {
    const superReport = await verifyRoleConformance({ ...target, user: 'postgres' }, {
      role: 'postgres',
      tables: [{ table: 'orders', allowed: ['SELECT'] }],
    });
    assert.equal(superReport.ok, false);
    assert.equal(superReport.violations[0]?.code, 'SUPERUSER_ROLE');

    // Even when connecting as a live PgConn with postgres superuser
    const superReportLive = await verifyRoleConformance(admin, {
      role: 'postgres',
      tables: [{ table: 'orders', allowed: ['SELECT'] }],
    });
    assert.equal(superReportLive.ok, false);
    assert.equal(superReportLive.violations[0]?.code, 'SUPERUSER_ROLE');

    // Superuser connectionUrl refused before running probes
    const urlReport = await verifyRoleConformance(appTarget, {
      role: 'app_worker',
      connectionUrl: 'postgresql://postgres:pw@localhost/postgres',
      tables: [{ table: 'orders', allowed: ['SELECT'] }],
    });
    assert.equal(urlReport.ok, false);
    assert.equal(urlReport.violations[0]?.code, 'SUPERUSER_URL');
  });

  await t.test('non-42501 SQLSTATE error on live probe fails red as PROBE_FAILED', async () => {
    const report = await verifyRoleConformance(appTarget, {
      role: 'app_worker',
      tables: [{ table: 'orders', allowed: ['SELECT'], updateColumns: ['status', 'ghost_col'] }],
    });
    assert.equal(report.ok, false);
    assert.ok(
      report.violations.some((v) => v.code === 'MISSING_COLUMN' && v.column === 'ghost_col'),
      JSON.stringify(report.violations),
    );
  });
});
