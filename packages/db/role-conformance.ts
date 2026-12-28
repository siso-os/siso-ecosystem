// role-conformance: real-PG16 least-privilege table and column (UPDATE) grant verifier.
// Status: available via `packages/kit/gold-gate.ts` (`gold.roles`), OFF by default (not switched on in CI yet).
// Reuses pg-wire.ts (no `pg` dep) and non-superuser-guard.ts.
// Fail-closed: ONLY SQLSTATE 42501 counts as denied; missing tables, missing columns,
// syntax errors, other SQLSTATEs, and superuser logins/URLs MUST fail red.
import { assertNotSuperuser } from './non-superuser-guard.ts';
import { PgConn, PgError, quoteIdent, type PgTarget } from './pg-wire.ts';

export const INSUFFICIENT_PRIVILEGE_SQLSTATE = '42501';

export type TablePrivilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
const ALL_DML_PRIVS: readonly TablePrivilege[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

export interface TableGrantSpec {
  /** Schema name (defaults to `spec.schema ?? 'public'`). */
  readonly schema?: string;
  /** Table name (plain lower-case PG identifier). */
  readonly table: string;
  /** Exact allowed table-level DML privileges. Anything omitted must be denied (42501 & has_table_privilege = false). */
  readonly allowed: readonly TablePrivilege[];
  /**
   * Exact allowed column-level UPDATE grants (checked via `has_column_privilege` and `EXPLAIN UPDATE`).
   * If omitted, every column is expected to match whether `'UPDATE'` is in `allowed`.
   * If supplied (including `[]`), every column in the table is checked against this exact allowlist.
   */
  readonly updateColumns?: readonly string[];
}

export interface RoleConformanceSpec {
  /** Expected restricted non-superuser role name. */
  readonly role: string;
  /** Default schema name (defaults to `'public'`). */
  readonly schema?: string;
  /** Tables and exact least-privilege grant expectations (must be non-empty). */
  readonly tables: readonly TableGrantSpec[];
  /** Optional connection URL to pre-validate before connecting (refuses superuser URLs). */
  readonly connectionUrl?: string;
}

export type RoleConformanceViolationCode =
  | 'SUPERUSER_ROLE'
  | 'SUPERUSER_URL'
  | 'ROLE_MISMATCH'
  | 'EMPTY_SPEC'
  | 'INVALID_SPEC'
  | 'MISSING_TABLE'
  | 'MISSING_COLUMN'
  | 'UNEXPECTED_TABLE_GRANT'
  | 'MISSING_TABLE_GRANT'
  | 'UNEXPECTED_COLUMN_UPDATE_GRANT'
  | 'MISSING_COLUMN_UPDATE_GRANT'
  | 'PROBE_FAILED';

export interface RoleConformanceViolation {
  readonly code: RoleConformanceViolationCode;
  readonly table: string;
  readonly column?: string;
  readonly privilege?: TablePrivilege;
  readonly sqlstate?: string;
  readonly message: string;
}

export interface RoleProbeResult {
  readonly table: string;
  readonly probe: string;
  readonly expected: 'allow' | 'deny';
  readonly outcome: 'allowed' | 'denied' | 'error';
  readonly sqlstate?: string;
  readonly ok: boolean;
}

export interface RoleConformanceReport {
  readonly ok: boolean;
  readonly role: string;
  readonly checkedTables: number;
  readonly checkedProbes: number;
  readonly violations: readonly RoleConformanceViolation[];
  readonly probes: readonly RoleProbeResult[];
}

/** True iff the SQLSTATE is strictly `42501` (`insufficient_privilege`). */
export function isPermissionDeniedSqlstate(sqlstate: string | undefined): sqlstate is typeof INSUFFICIENT_PRIVILEGE_SQLSTATE {
  return sqlstate === INSUFFICIENT_PRIVILEGE_SQLSTATE;
}

/**
 * Identifier-safe SQL tagged template for fixed probe queries.
 * Every interpolated value MUST be a plain lower-case PostgreSQL identifier validated by `quoteIdent`.
 */
function sql(strings: TemplateStringsArray, ...identifiers: readonly string[]): string {
  let out = strings[0] ?? '';
  for (let i = 0; i < identifiers.length; i++) {
    out += quoteIdent(identifiers[i] ?? '');
    out += strings[i + 1] ?? '';
  }
  return out;
}

const SUPERUSER_NAMES = new Set(['postgres', 'rdsadmin', 'cloudsqlsuperuser', 'azure_pg_admin', 'supabase_admin']);

/**
 * Validates a PostgreSQL connection URL before connecting.
 * Refuses missing/empty usernames (which default to superuser) and known superuser names (`postgres`, etc.).
 */
export function checkRoleUrl(rawUrl: string): RoleConformanceViolation | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      code: 'INVALID_SPEC',
      table: '',
      message: 'connectionUrl is not a valid URL',
    };
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return {
      code: 'INVALID_SPEC',
      table: '',
      message: `connectionUrl must use postgres:// or postgresql:// (got ${parsed.protocol})`,
    };
  }
  const userFromUrl = decodeURIComponent(parsed.username).trim().toLowerCase();
  const userFromQuery = (parsed.searchParams.get('user') ?? '').trim().toLowerCase();
  const effectiveUser = userFromUrl !== '' ? userFromUrl : userFromQuery;
  if (effectiveUser === '') {
    return {
      code: 'SUPERUSER_URL',
      table: '',
      message: 'connectionUrl omits username (defaults to superuser); specify a restricted non-superuser role',
    };
  }
  if (SUPERUSER_NAMES.has(effectiveUser)) {
    return {
      code: 'SUPERUSER_URL',
      table: '',
      message: `connectionUrl logs in as superuser role "${effectiveUser}"; refusing`,
    };
  }
  return null;
}

/** Throws if `rawUrl` uses a superuser login or invalid scheme. */
export function assertNonSuperuserUrl(rawUrl: string): void {
  const violation = checkRoleUrl(rawUrl);
  if (violation) throw new Error(`${violation.code}: ${violation.message}`);
}

const isConn = (v: PgTarget | PgConn): v is PgConn => v instanceof PgConn;

function failReport(role: string, violations: readonly RoleConformanceViolation[], probes: readonly RoleProbeResult[] = []): RoleConformanceReport {
  return {
    ok: false,
    role,
    checkedTables: 0,
    checkedProbes: probes.length,
    violations,
    probes,
  };
}

async function runSqlProbe(
  conn: PgConn,
  tableLabel: string,
  probeLabel: string,
  probeSql: string,
  expected: 'allow' | 'deny',
  privilege: TablePrivilege,
  column?: string,
): Promise<{ readonly probe: RoleProbeResult; readonly violation: RoleConformanceViolation | null }> {
  try {
    await conn.query(probeSql);
    if (expected === 'allow') {
      return {
        probe: { table: tableLabel, probe: probeLabel, expected, outcome: 'allowed', ok: true },
        violation: null,
      };
    }
    const code: RoleConformanceViolationCode = column !== undefined ? 'UNEXPECTED_COLUMN_UPDATE_GRANT' : 'UNEXPECTED_TABLE_GRANT';
    const target = column !== undefined ? `${tableLabel}.${column}` : tableLabel;
    return {
      probe: { table: tableLabel, probe: probeLabel, expected, outcome: 'allowed', ok: false },
      violation: {
        code,
        table: tableLabel,
        ...(column !== undefined ? { column } : {}),
        privilege,
        message: `${probeLabel} succeeded on ${target} when ${privilege} should be denied (42501)`,
      },
    };
  } catch (err) {
    const sqlstate = err instanceof PgError ? err.code : undefined;
    const msg = err instanceof Error ? err.message : String(err);

    // ONLY SQLSTATE 42501 counts as denied!
    if (isPermissionDeniedSqlstate(sqlstate)) {
      if (expected === 'deny') {
        return {
          probe: { table: tableLabel, probe: probeLabel, expected, outcome: 'denied', sqlstate, ok: true },
          violation: null,
        };
      }
      const code: RoleConformanceViolationCode = column !== undefined ? 'MISSING_COLUMN_UPDATE_GRANT' : 'MISSING_TABLE_GRANT';
      const target = column !== undefined ? `${tableLabel}.${column}` : tableLabel;
      return {
        probe: { table: tableLabel, probe: probeLabel, expected, outcome: 'denied', sqlstate, ok: false },
        violation: {
          code,
          table: tableLabel,
          ...(column !== undefined ? { column } : {}),
          privilege,
          sqlstate,
          message: `${probeLabel} was denied (${sqlstate}) on ${target} when ${privilege} should be allowed`,
        },
      };
    }

    // Any other error (missing table 42P01, missing column 42703, syntax error 42601, etc.) MUST fail red.
    return {
      probe: { table: tableLabel, probe: probeLabel, expected, outcome: 'error', ...(sqlstate !== undefined ? { sqlstate } : {}), ok: false },
      violation: {
        code: 'PROBE_FAILED',
        table: tableLabel,
        ...(column !== undefined ? { column } : {}),
        privilege,
        ...(sqlstate !== undefined ? { sqlstate } : {}),
        message: `${probeLabel} failed with non-42501 error (${sqlstate ?? 'unknown'}): ${msg}`,
      },
    };
  }
}

/**
 * Verifies exact least-privilege table & column (`UPDATE`) grants on a real PG16 database.
 * Uses `SELECT ... LIMIT 0`, `EXPLAIN INSERT|UPDATE|DELETE`, `has_table_privilege`, and `has_column_privilege`.
 * Refuses superuser URLs/logins and treats ONLY SQLSTATE `42501` as permission denied.
 */
export async function verifyRoleConformance(
  targetOrConn: PgTarget | PgConn,
  spec: RoleConformanceSpec,
): Promise<RoleConformanceReport> {
  if (spec.tables.length === 0) {
    return failReport(spec.role, [{ code: 'EMPTY_SPEC', table: '', message: 'spec.tables must not be empty' }]);
  }

  try {
    quoteIdent(spec.role);
  } catch (e) {
    return failReport(spec.role, [{ code: 'INVALID_SPEC', table: '', message: e instanceof Error ? e.message : String(e) }]);
  }

  if (spec.connectionUrl !== undefined) {
    const urlViolation = checkRoleUrl(spec.connectionUrl);
    if (urlViolation) return failReport(spec.role, [urlViolation]);
  }

  if (!isConn(targetOrConn)) {
    const loginUser = (targetOrConn.user ?? 'postgres').trim().toLowerCase();
    if (SUPERUSER_NAMES.has(loginUser)) {
      return failReport(spec.role, [{
        code: 'SUPERUSER_ROLE',
        table: '',
        message: `refusing to run role conformance as superuser login "${loginUser}"`,
      }]);
    }
  }

  const ownsConn = !isConn(targetOrConn);
  const conn = isConn(targetOrConn) ? targetOrConn : await PgConn.connect(targetOrConn);
  const violations: RoleConformanceViolation[] = [];
  const probes: RoleProbeResult[] = [];
  let checkedTables = 0;

  try {
    // 1. Refuse superuser / bypassrls sessions fail-closed.
    try {
      await assertNotSuperuser(async () => {
        const res = await conn.query('SHOW is_superuser');
        return res.rows[0]?.[0] ?? '';
      });
    } catch (e) {
      return failReport(spec.role, [{
        code: 'SUPERUSER_ROLE',
        table: '',
        message: e instanceof Error ? e.message : String(e),
      }]);
    }

    const roleRows = await conn.queryObjects(
      'SELECT current_user AS rolname, rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    const roleRow = roleRows[0];
    const currentUser = roleRow?.['rolname'] ?? '';
    if (roleRow?.['rolsuper'] === 't' || roleRow?.['rolbypassrls'] === 't') {
      return failReport(currentUser || spec.role, [{
        code: 'SUPERUSER_ROLE',
        table: '',
        message: `active role "${currentUser}" has rolsuper=${roleRow['rolsuper'] ?? '?'} rolbypassrls=${roleRow['rolbypassrls'] ?? '?'}; refusing`,
      }]);
    }
    if (currentUser !== spec.role) {
      return failReport(currentUser || spec.role, [{
        code: 'ROLE_MISMATCH',
        table: '',
        message: `expected current_user "${spec.role}", connected as "${currentUser}"`,
      }]);
    }

    // 2. Verify each table's existence, catalog privilege flags, column UPDATE grants, and live probes.
    for (const tableSpec of spec.tables) {
      const schemaName = tableSpec.schema ?? spec.schema ?? 'public';
      try {
        quoteIdent(schemaName);
        quoteIdent(tableSpec.table);
      } catch (e) {
        violations.push({
          code: 'INVALID_SPEC',
          table: `${schemaName}.${tableSpec.table}`,
          message: e instanceof Error ? e.message : String(e),
        });
        continue;
      }

      const tableLabel = `${schemaName}.${tableSpec.table}`;
      checkedTables += 1;

      const relRows = await conn.queryObjects(
        `SELECT c.oid::text AS oid FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm')`,
        [schemaName, tableSpec.table],
      );
      const oid = relRows[0]?.['oid'] ?? null;
      if (oid === null) {
        violations.push({
          code: 'MISSING_TABLE',
          table: tableLabel,
          sqlstate: '42P01',
          message: `table ${tableLabel} does not exist (never counted as denied)`,
        });
        continue;
      }

      const allowedSet = new Set<TablePrivilege>(tableSpec.allowed);

      // 2a. has_table_privilege checks for SELECT, INSERT, UPDATE, DELETE
      for (const priv of ALL_DML_PRIVS) {
        const res = await conn.queryObjects(
          'SELECT has_table_privilege(current_user, $1::oid, $2) AS ok',
          [oid, priv],
        );
        const hasPriv = res[0]?.['ok'] === 't';
        const wantPriv = allowedSet.has(priv);
        if (hasPriv && !wantPriv) {
          violations.push({
            code: 'UNEXPECTED_TABLE_GRANT',
            table: tableLabel,
            privilege: priv,
            message: `role "${spec.role}" unexpectedly holds table-level ${priv} on ${tableLabel}`,
          });
        } else if (!hasPriv && wantPriv) {
          violations.push({
            code: 'MISSING_TABLE_GRANT',
            table: tableLabel,
            privilege: priv,
            message: `role "${spec.role}" is missing expected table-level ${priv} on ${tableLabel}`,
          });
        }
      }

      // 2b. Live SELECT ... LIMIT 0 probe
      const selProbe = await runSqlProbe(
        conn,
        tableLabel,
        'SELECT LIMIT 0',
        sql`SELECT * FROM ${schemaName}.${tableSpec.table} LIMIT 0`,
        allowedSet.has('SELECT') ? 'allow' : 'deny',
        'SELECT',
      );
      probes.push(selProbe.probe);
      if (selProbe.violation) violations.push(selProbe.violation);

      // 2c. Live EXPLAIN INSERT probe
      const insProbe = await runSqlProbe(
        conn,
        tableLabel,
        'EXPLAIN INSERT',
        sql`EXPLAIN INSERT INTO ${schemaName}.${tableSpec.table} DEFAULT VALUES`,
        allowedSet.has('INSERT') ? 'allow' : 'deny',
        'INSERT',
      );
      probes.push(insProbe.probe);
      if (insProbe.violation) violations.push(insProbe.violation);

      // 2d. Live EXPLAIN DELETE probe
      const delProbe = await runSqlProbe(
        conn,
        tableLabel,
        'EXPLAIN DELETE',
        sql`EXPLAIN DELETE FROM ${schemaName}.${tableSpec.table} WHERE false`,
        allowedSet.has('DELETE') ? 'allow' : 'deny',
        'DELETE',
      );
      probes.push(delProbe.probe);
      if (delProbe.violation) violations.push(delProbe.violation);

      // 2e. Column-level UPDATE checks (has_column_privilege + EXPLAIN UPDATE)
      const colRows = await conn.queryObjects(
        'SELECT attname FROM pg_catalog.pg_attribute WHERE attrelid = $1::oid AND attnum > 0 AND NOT attisdropped ORDER BY attnum',
        [oid],
      );
      const tableCols = colRows.map((r) => r['attname'] ?? '').filter((c) => c !== '');
      const tableColSet = new Set(tableCols);

      if (tableSpec.updateColumns !== undefined) {
        for (const reqCol of tableSpec.updateColumns) {
          if (!tableColSet.has(reqCol)) {
            violations.push({
              code: 'MISSING_COLUMN',
              table: tableLabel,
              column: reqCol,
              sqlstate: '42703',
              message: `expected UPDATE column "${reqCol}" does not exist on ${tableLabel}`,
            });
          }
        }
      }

      const updateAllowSet = tableSpec.updateColumns !== undefined ? new Set(tableSpec.updateColumns) : null;
      for (const col of tableCols) {
        try {
          quoteIdent(col);
        } catch (e) {
          violations.push({
            code: 'INVALID_SPEC',
            table: tableLabel,
            column: col,
            message: e instanceof Error ? e.message : String(e),
          });
          continue;
        }
        const wantColUpdate = updateAllowSet !== null ? updateAllowSet.has(col) : allowedSet.has('UPDATE');
        const colPrivRows = await conn.queryObjects(
          'SELECT has_column_privilege(current_user, $1::oid, $2, $3) AS ok',
          [oid, col, 'UPDATE'],
        );
        const hasColUpdate = colPrivRows[0]?.['ok'] === 't';
        if (hasColUpdate && !wantColUpdate) {
          violations.push({
            code: 'UNEXPECTED_COLUMN_UPDATE_GRANT',
            table: tableLabel,
            column: col,
            privilege: 'UPDATE',
            message: `role "${spec.role}" unexpectedly holds UPDATE on ${tableLabel}.${col}`,
          });
        } else if (!hasColUpdate && wantColUpdate) {
          violations.push({
            code: 'MISSING_COLUMN_UPDATE_GRANT',
            table: tableLabel,
            column: col,
            privilege: 'UPDATE',
            message: `role "${spec.role}" is missing expected UPDATE on ${tableLabel}.${col}`,
          });
        }

        const updProbe = await runSqlProbe(
          conn,
          tableLabel,
          `EXPLAIN UPDATE (${col})`,
          sql`EXPLAIN UPDATE ${schemaName}.${tableSpec.table} SET ${col} = DEFAULT WHERE false`,
          wantColUpdate ? 'allow' : 'deny',
          'UPDATE',
          col,
        );
        probes.push(updProbe.probe);
        if (updProbe.violation) violations.push(updProbe.violation);
      }
    }

    return {
      ok: violations.length === 0,
      role: currentUser,
      checkedTables,
      checkedProbes: probes.length,
      violations,
      probes,
    };
  } finally {
    if (ownsConn) await conn.close();
  }
}
