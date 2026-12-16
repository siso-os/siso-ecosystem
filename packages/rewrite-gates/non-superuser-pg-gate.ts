// non-superuser-pg-gate: app and route tests must connect to Postgres as the least-privilege role production uses.
// A superuser skips every GRANT, every row-level-security policy and every ownership check, so a suite can be fully
// green while production fails its first write with `42501 permission denied`. This gate asks the live connection who
// it is and refuses superuser, BYPASSRLS, CREATEDB, CREATEROLE and REPLICATION. A static pass also flags test harness
// sources that hard-code the bootstrap superuser or trust authentication.
//
// Zero dependencies: the caller passes a `PgQuery` port (any driver, or a psql wrapper) so this module never imports one.
import { finding, isRecord, report } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'non-superuser-pg';

/** Runs one SQL statement and returns its rows as plain objects. */
export type PgQuery = (sql: string) => Promise<readonly unknown[]>;

export const ROLE_FLAGS: readonly string[] = ['rolsuper', 'rolbypassrls', 'rolcreatedb', 'rolcreaterole', 'rolreplication'];

export const IDENTITY_SQL = 'SELECT current_user AS login_name, current_setting(\'is_superuser\') AS is_superuser';
/** Static text (no interpolation); its column list must equal ROLE_FLAGS, which the tests assert. */
export const ROLE_FLAGS_SQL =
  'SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_catalog.pg_roles WHERE rolname = current_user';

export interface RoleFacts {
  readonly login: string;
  readonly superuserSession: boolean;
  readonly flags: Readonly<Record<string, boolean>>;
}

export interface PgGuardOptions {
  /** Flags that may be on for this connection, each with a reason, e.g. a migration runner holding CREATEROLE. */
  readonly allowFlags?: Readonly<Record<string, string>>;
  /** Role names that are never acceptable for app connections. */
  readonly forbiddenLogins?: readonly string[];
}

export const DEFAULT_FORBIDDEN_LOGINS: readonly string[] = ['postgres', 'root', 'admin', 'rdsadmin', 'cloudsqladmin'];

/** Postgres renders booleans as true/'t'/'on'/'true' depending on driver and setting; normalize them all. */
export function pgBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return ['t', 'true', 'on', 'yes', '1'].includes(value.trim().toLowerCase());
  return value === 1;
}

/** Reads identity and role flags through the port. Throws if the catalog returns nothing (fail closed). */
export async function readRoleFacts(query: PgQuery): Promise<RoleFacts> {
  const [identity] = await query(IDENTITY_SQL);
  const [flagsRow] = await query(ROLE_FLAGS_SQL);
  if (!isRecord(identity) || !isRecord(flagsRow)) {
    throw new Error('non-superuser-pg: catalog returned no row for current_user; cannot prove least privilege');
  }
  const flags: Record<string, boolean> = {};
  for (const flag of ROLE_FLAGS) flags[flag] = pgBool(flagsRow[flag]);
  const name = identity['login_name'];
  return { login: typeof name === 'string' ? name : '', superuserSession: pgBool(identity['is_superuser']), flags };
}

/** Pure verdict over role facts. */
export function judgeRole(facts: RoleFacts, options: PgGuardOptions = {}): GateReport {
  const findings: Finding[] = [];
  const allow = options.allowFlags ?? {};
  const subject = facts.login === '' ? '(unknown role)' : facts.login;
  if (facts.login === '') findings.push(finding(GATE, 'ROLE_UNKNOWN', 'hard', subject, 'current_user is empty'));
  if (facts.superuserSession) {
    findings.push(finding(GATE, 'IS_SUPERUSER', 'hard', subject, 'connection is superuser; grants and RLS are bypassed'));
  }
  if ((options.forbiddenLogins ?? DEFAULT_FORBIDDEN_LOGINS).includes(facts.login)) {
    findings.push(finding(GATE, 'FORBIDDEN_ROLE', 'hard', subject, 'bootstrap/admin role used for an app connection'));
  }
  let raised = 0;
  for (const flag of ROLE_FLAGS) {
    if (facts.flags[flag] !== true) continue;
    raised += 1;
    const reason = allow[flag];
    if (flag === 'rolsuper' || reason === undefined || reason.trim().length < 8) {
      findings.push(finding(GATE, `FLAG_${flag.toUpperCase()}`, 'hard', subject, `role holds ${flag}`));
    }
  }
  return report(GATE, findings, { flagsRaised: raised });
}

/** Asks the connection and judges it. Use in a suite's before() hook. */
export async function checkConnection(query: PgQuery, options: PgGuardOptions = {}): Promise<GateReport> {
  return judgeRole(await readRoleFacts(query), options);
}

/** Throws with every finding when the connection is privileged; resolves silently otherwise. */
export async function assertLeastPrivilege(query: PgQuery, options: PgGuardOptions = {}): Promise<void> {
  const r = await checkConnection(query, options);
  if (!r.ok) throw new Error(`non-superuser-pg refused connection:\n${r.findings.map((f) => `  ${f.code}: ${f.message}`).join('\n')}`);
}

const STATIC_PATTERNS: readonly { readonly code: string; readonly pattern: RegExp; readonly message: string }[] = [
  { code: 'URL_SUPERUSER', pattern: /postgres(?:ql)?:\/\/postgres(?::[^@\s'"`]*)?@/, message: 'connection URL logs in as postgres' },
  { code: 'FLAG_SUPERUSER', pattern: /(?:^|\s)-U\s*postgres\b/, message: 'CLI connects with -U postgres' },
  { code: 'KV_SUPERUSER', pattern: /\buser\s*[:=]\s*['"]postgres['"]/, message: 'driver config sets user postgres' },
  { code: 'TRUST_AUTH', pattern: /--auth(?:-local|-host)?=trust\b/, message: 'initdb trust auth lets any role in unchecked' },
  { code: 'SET_ROLE_SUPER', pattern: /\bALTER\s+ROLE\s+\w+\s+(?:WITH\s+)?SUPERUSER\b/i, message: 'test setup promotes a role to superuser' },
];

/** Static pass over harness sources (path -> text). Lines with `pg-guard-ok: <reason>` are exempt. */
export function scanHarnessSources(tree: ReadonlyMap<string, string>): GateReport {
  const findings: Finding[] = [];
  for (const [path, text] of tree) {
    for (const [index, line] of text.split('\n').entries()) {
      if (/pg-guard-ok:\s*\S{4,}/.test(line)) continue;
      for (const rule of STATIC_PATTERNS) {
        if (rule.pattern.test(line)) findings.push(finding(GATE, rule.code, 'hard', `${path}:${index + 1}`, rule.message));
      }
    }
  }
  return report(GATE, findings, { files: tree.size });
}
