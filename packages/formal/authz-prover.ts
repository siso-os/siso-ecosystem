// SPDX-License-Identifier: MIT
// Zero-dependency bounded model checker & symbolic RLS prover for multi-tenant RBAC + ABAC + Postgres RLS.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SCHEMAS = {
  model: 'siso.authz-model/1',
  proof: 'siso.authz-proof/1',
} as const;

export const AUTHZ_MODEL_SCHEMA = SCHEMAS.model;
export const AUTHZ_PROOF_SCHEMA = SCHEMAS.proof;

export type AuthzVerdict = 'PROVED' | 'REFUTED' | 'ERROR';

export type AuthzInvariantId =
  | 'cross-tenant-isolation'
  | 'no-privilege-escalation'
  | 'rls-mandatory-on-sensitive-tables'
  | 'fail-closed-missing-context'
  | 'separation-of-duties';

export type RlsCommand = 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

export interface AuthzPrincipal {
  readonly id: string;
  readonly tenant: string;
  readonly roles: readonly string[];
  readonly attributes?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface AuthzRole {
  readonly name: string;
  readonly capabilities: readonly string[];
  readonly grants?: readonly string[];
  readonly canGrantRoles?: readonly string[];
  readonly delegatesTo?: readonly string[];
}

export interface AuthzDelegation {
  readonly fromRole: string;
  readonly toRole: string;
}

export interface AbacRule {
  readonly id: string;
  readonly effect: 'allow' | 'deny';
  readonly roles?: readonly string[];
  readonly actions: readonly string[];
  readonly resource: string;
  readonly tenantScoped?: boolean;
  readonly condition?: string;
}

export interface RlsPolicySpec {
  readonly name: string;
  readonly table: string;
  readonly command: RlsCommand;
  readonly permissive: boolean;
  readonly roles: readonly string[];
  readonly usingExpr?: string;
  readonly withCheckExpr?: string;
  readonly sourceFile?: string;
}

export interface RlsTableSpec {
  readonly name: string;
  readonly schema?: string;
  readonly columns: readonly string[];
  readonly rlsEnabled: boolean;
  readonly rlsForced: boolean;
  readonly nonBypassRole?: boolean;
  readonly tenantColumn?: string;
  readonly policies: readonly RlsPolicySpec[];
  readonly sourceFile?: string;
}

export interface SecurityDefinerFunctionSpec {
  readonly name: string;
  readonly securityDefiner: boolean;
  readonly hasSearchPath: boolean;
  readonly searchPath?: string;
  readonly hasTenantCheck: boolean;
  readonly body: string;
  readonly sourceFile?: string;
}

export interface SodRuleSpec {
  readonly id: string;
  readonly action: string;
  readonly initiateCapability: string;
  readonly approveCapability: string;
}

export interface AuthzModel {
  readonly schema: typeof AUTHZ_MODEL_SCHEMA;
  readonly tenants?: readonly string[];
  readonly principals?: readonly AuthzPrincipal[];
  readonly roles?: readonly AuthzRole[];
  readonly delegations?: readonly AuthzDelegation[];
  readonly privilegedCapabilities?: readonly string[];
  readonly privilegedRoles?: readonly string[];
  readonly abacRules?: readonly AbacRule[];
  readonly tables?: readonly RlsTableSpec[];
  readonly functions?: readonly SecurityDefinerFunctionSpec[];
  readonly separationOfDuties?: readonly SodRuleSpec[];
}

export interface CounterexampleWitness {
  readonly invariant: AuthzInvariantId;
  readonly summary: string;
  readonly principal?: string;
  readonly role?: string;
  readonly rolePath?: readonly string[];
  readonly capability?: string;
  readonly tenant?: string;
  readonly targetTenant?: string;
  readonly table?: string;
  readonly policy?: string;
  readonly fn?: string;
  readonly action?: string;
  readonly clause?: 'USING' | 'WITH CHECK' | 'BODY' | 'POLICY';
  readonly expression?: string;
  readonly sessionContext?: Readonly<Record<string, string | null>>;
  readonly row?: Readonly<Record<string, string | boolean | null>>;
}

export interface InvariantResult {
  readonly id: AuthzInvariantId;
  readonly status: AuthzVerdict;
  readonly checkedStates: number;
  readonly violationCount: number;
  readonly summary: string;
}

export interface ProofStats {
  readonly tablesAnalyzed: number;
  readonly policiesAnalyzed: number;
  readonly functionsAnalyzed: number;
  readonly rolesAnalyzed: number;
  readonly principalsAnalyzed: number;
  readonly statesExplored: number;
  readonly invariantsPassed: number;
  readonly invariantsFailed: number;
}

export interface AuthzProofReceipt {
  readonly schema: typeof AUTHZ_PROOF_SCHEMA;
  readonly verdict: AuthzVerdict;
  readonly invariants: readonly InvariantResult[];
  readonly counterexamples: readonly CounterexampleWitness[];
  readonly stats: ProofStats;
  readonly error?: string;
  readonly digest: string;
}

export interface SqlParseResult {
  readonly tables: readonly RlsTableSpec[];
  readonly functions: readonly SecurityDefinerFunctionSpec[];
}

export interface ProveAuthzOptions {
  readonly strict?: boolean;
}

const DEFAULT_PRIVILEGED_CAPS: readonly string[] = ['admin', 'owner', 'billing:payout', 'policy:write'];
const DEFAULT_ELEVATED_TARGETS = new Set(['admin', 'owner', 'superadmin', 'root']);
const TENANT_COL_NAMES = new Set(['tenant_id', 'org_id', 'organization_id', 'workspace_id', 'account_id']);
const SENSITIVE_COL_PATTERNS = [
  /^tenant_id$/, /^org_id$/, /^organization_id$/, /^workspace_id$/, /^account_id$/,
  /email/, /phone/, /salary/, /iban/, /amount/, /payout/, /invoice/,
  /payroll/, /ssn/, /tax_id/, /bank_account/, /card_number/, /password/, /secret/,
];
const SENSITIVE_TABLE_PATTERNS = [
  /invoice/, /payout/, /payroll/, /salary/, /salaries/, /payment/, /billing/, /customer/, /staff/, /user/,
];
const DEFAULT_SOD_PAIRS: readonly SodRuleSpec[] = [
  { id: 'sod-payout', action: 'payout:release', initiateCapability: 'payout:initiate', approveCapability: 'payout:approve' },
  { id: 'sod-billing-payout', action: 'billing:payout', initiateCapability: 'billing:initiate', approveCapability: 'billing:approve' },
  { id: 'sod-merge-main', action: 'merge:main', initiateCapability: 'merge:propose', approveCapability: 'merge:approve' },
  { id: 'sod-role-elevation', action: 'role:elevation', initiateCapability: 'role:request', approveCapability: 'role:approve' },
];
const ALL_INVARIANT_IDS: readonly AuthzInvariantId[] = [
  'cross-tenant-isolation',
  'no-privilege-escalation',
  'rls-mandatory-on-sensitive-tables',
  'fail-closed-missing-context',
  'separation-of-duties',
];
const SQL_COMMANDS: readonly Exclude<RlsCommand, 'ALL'>[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const entry = value[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

function computeDigest(payload: Omit<AuthzProofReceipt, 'digest'>): string {
  const json = JSON.stringify(canonicalize(payload));
  return `sha256:${createHash('sha256').update(json).digest('hex')}`;
}

function normalizeIdent(raw: string): string {
  return raw.trim().replace(/^"+|"+$/g, '').toLowerCase();
}

function splitQualifiedName(raw: string): { readonly schema?: string; readonly name: string } {
  const parts = raw.trim().split('.').map((p) => normalizeIdent(p)).filter((p) => p.length > 0);
  if (parts.length >= 2) {
    const schema = parts[0];
    const name = parts[parts.length - 1] ?? '';
    return schema !== undefined ? { schema, name } : { name };
  }
  return { name: parts[0] ?? '' };
}

function detectTenantColumn(table: RlsTableSpec): string | undefined {
  if (table.tenantColumn !== undefined && table.tenantColumn.trim() !== '') {
    return normalizeIdent(table.tenantColumn);
  }
  for (const col of table.columns) {
    const norm = normalizeIdent(col);
    if (TENANT_COL_NAMES.has(norm)) return norm;
  }
  return undefined;
}

function findSensitiveReasons(table: RlsTableSpec): string[] {
  const reasons: string[] = [];
  for (const col of table.columns) {
    const norm = normalizeIdent(col);
    if (SENSITIVE_COL_PATTERNS.some((re) => re.test(norm))) reasons.push(`column:${norm}`);
  }
  const tName = normalizeIdent(table.name);
  if (reasons.length === 0 && SENSITIVE_TABLE_PATTERNS.some((re) => re.test(tName))) {
    reasons.push(`table:${tName}`);
  }
  return reasons;
}

// ---------- SQL Lexing & Statement Splitting ----------

function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  const rest = sql.slice(pos);
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
  return m ? m[0] : null;
}

function splitSqlStatements(sql: string, sourceFile: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  let parenDepth = 0;

  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      current += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw new Error(`${sourceFile}: unterminated block comment`);
      i = end + 2;
      current += ' ';
      continue;
    }
    if (ch === '\'') {
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === '\'') {
          if (sql[j + 1] === '\'') { j += 2; continue; }
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (!closed) throw new Error(`${sourceFile}: unterminated string literal`);
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { j += 2; continue; }
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (!closed) throw new Error(`${sourceFile}: unterminated quoted identifier`);
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    const tag = matchDollarTag(sql, i);
    if (tag !== null) {
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) throw new Error(`${sourceFile}: unterminated dollar-quoted block ${tag}`);
      current += sql.slice(i, end + tag.length);
      i = end + tag.length;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) throw new Error(`${sourceFile}: unbalanced closing parenthesis`);
    }
    if (ch === ';' && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }

  if (parenDepth !== 0) throw new Error(`${sourceFile}: unbalanced parentheses in SQL`);
  const tail = current.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function extractBalancedParen(text: string, openIdx: number): { readonly content: string; readonly endIdx: number } {
  if (text[openIdx] !== '(') throw new Error('expected opening parenthesis');
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '\'') {
      i++;
      while (i < text.length) {
        if (text[i] === '\'' && text[i + 1] === '\'') { i += 2; continue; }
        if (text[i] === '\'') { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '"' && text[i + 1] === '"') { i += 2; continue; }
        if (text[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { content: text.slice(openIdx + 1, i), endIdx: i };
    }
    i++;
  }
  throw new Error('unbalanced parenthesis');
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? '';
    if (ch === '\'') {
      i++;
      while (i < body.length) {
        if (body[i] === '\'' && body[i + 1] === '\'') { i += 2; continue; }
        if (body[i] === '\'') { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

const TABLE_CONSTRAINT_PREFIX = /^(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE|LIKE)\b/i;

const CREATE_TABLE_HEAD_RE = new RegExp(
  '^CREATE\\s+(?:UNLOGGED\\s+|TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?'
  + '((?:"[^"]+"|[A-Za-z_][\\w$]*)(?:\\.(?:"[^"]+"|[A-Za-z_][\\w$]*))?)\\s*\\(',
  'i',
);

function parseCreateTable(stmt: string, sourceFile: string): RlsTableSpec {
  const head = CREATE_TABLE_HEAD_RE.exec(stmt);
  if (!head || head[1] === undefined) {
    throw new Error(`${sourceFile}: malformed CREATE TABLE statement`);
  }
  const openIdx = head[0].length - 1;
  const { content } = extractBalancedParen(stmt, openIdx);
  const { schema, name } = splitQualifiedName(head[1]);
  if (name === '') throw new Error(`${sourceFile}: empty table name in CREATE TABLE`);

  const columns: string[] = [];
  for (const item of splitTopLevelCommas(content)) {
    if (item === '' || TABLE_CONSTRAINT_PREFIX.test(item)) continue;
    const colMatch = /^("[^"]+"|[A-Za-z_][\w$]*)\s+\S+/.exec(item);
    if (!colMatch || colMatch[1] === undefined) {
      throw new Error(`${sourceFile}: malformed column definition in table ${name}: ${item.slice(0, 40)}`);
    }
    columns.push(normalizeIdent(colMatch[1]));
  }
  if (columns.length === 0) {
    throw new Error(`${sourceFile}: table ${name} has no columns`);
  }
  return {
    name,
    ...(schema !== undefined ? { schema } : {}),
    columns,
    rlsEnabled: false,
    rlsForced: false,
    policies: [],
    sourceFile,
  };
}

interface MutableTable {
  name: string;
  schema?: string;
  columns: string[];
  rlsEnabled: boolean;
  rlsForced: boolean;
  nonBypassRole?: boolean;
  tenantColumn?: string;
  policies: RlsPolicySpec[];
  sourceFile?: string;
}

function applyAlterTable(stmt: string, tables: Map<string, MutableTable>, sourceFile: string): void {
  const m = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)\s+([\s\S]+)$/i.exec(stmt);
  if (!m || m[1] === undefined || m[2] === undefined) {
    throw new Error(`${sourceFile}: malformed ALTER TABLE statement`);
  }
  const { schema, name } = splitQualifiedName(m[1]);
  let tbl = tables.get(name);
  if (!tbl) {
    tbl = {
      name,
      ...(schema !== undefined ? { schema } : {}),
      columns: [],
      rlsEnabled: false,
      rlsForced: false,
      policies: [],
      sourceFile,
    };
    tables.set(name, tbl);
  }
  const actions = splitTopLevelCommas(m[2]);
  for (const act of actions) {
    if (/\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(act)) tbl.rlsEnabled = true;
    else if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(act)) tbl.rlsEnabled = false;
    else if (/\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(act)) tbl.rlsForced = false;
    else if (/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(act)) tbl.rlsForced = true;
    else {
      const addCol = /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)\s+\S+/i.exec(act);
      if (addCol && addCol[1] !== undefined) {
        const col = normalizeIdent(addCol[1]);
        if (!tbl.columns.includes(col)) tbl.columns.push(col);
      }
    }
  }
}

function toRlsCommand(raw: string): RlsCommand {
  const upper = raw.toUpperCase();
  if (upper === 'SELECT' || upper === 'INSERT' || upper === 'UPDATE' || upper === 'DELETE' || upper === 'ALL') {
    return upper;
  }
  throw new Error(`unsupported RLS command: ${raw}`);
}

function parseCreatePolicy(stmt: string, sourceFile: string): RlsPolicySpec {
  const head = /^CREATE\s+POLICY\s+("[^"]+"|[A-Za-z_][\w$]*)\s+ON\s+((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)\b/i.exec(stmt);
  if (!head || head[1] === undefined || head[2] === undefined) {
    throw new Error(`${sourceFile}: malformed CREATE POLICY statement`);
  }
  const policyName = normalizeIdent(head[1]);
  const { name: tableName } = splitQualifiedName(head[2]);
  const rest = stmt.slice(head[0].length);

  let permissive = true;
  let command: RlsCommand = 'ALL';
  let roles: string[] = ['public'];
  let usingExpr: string | undefined;
  let withCheckExpr: string | undefined;

  let cursor = 0;
  const skipWs = (): void => {
    while (cursor < rest.length && /\s/.test(rest[cursor] ?? '')) cursor++;
  };
  while (cursor < rest.length) {
    skipWs();
    if (cursor >= rest.length) break;
    const slice = rest.slice(cursor);
    const asMatch = /^AS\s+(PERMISSIVE|RESTRICTIVE)\b/i.exec(slice);
    if (asMatch && asMatch[1] !== undefined) {
      permissive = asMatch[1].toUpperCase() === 'PERMISSIVE';
      cursor += asMatch[0].length;
      continue;
    }
    const forMatch = /^FOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(slice);
    if (forMatch && forMatch[1] !== undefined) {
      command = toRlsCommand(forMatch[1]);
      cursor += forMatch[0].length;
      continue;
    }
    const toMatch = /^TO\s+((?:(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*,\s*(?:"[^"]+"|[A-Za-z_][\w$]*))*))/i.exec(slice);
    if (toMatch && toMatch[1] !== undefined) {
      roles = toMatch[1].split(',').map((r) => normalizeIdent(r)).filter((r) => r.length > 0);
      cursor += toMatch[0].length;
      continue;
    }
    const usingMatch = /^USING\s*\(/i.exec(slice);
    if (usingMatch) {
      const openPos = cursor + usingMatch[0].length - 1;
      const { content, endIdx } = extractBalancedParen(rest, openPos);
      usingExpr = content.trim();
      cursor = endIdx + 1;
      continue;
    }
    const checkMatch = /^WITH\s+CHECK\s*\(/i.exec(slice);
    if (checkMatch) {
      const openPos = cursor + checkMatch[0].length - 1;
      const { content, endIdx } = extractBalancedParen(rest, openPos);
      withCheckExpr = content.trim();
      cursor = endIdx + 1;
      continue;
    }
    throw new Error(`${sourceFile}: unexpected clause in CREATE POLICY ${policyName}: ${slice.slice(0, 40)}`);
  }

  if (usingExpr === undefined && withCheckExpr === undefined) {
    throw new Error(`${sourceFile}: CREATE POLICY ${policyName} has neither USING nor WITH CHECK`);
  }
  return {
    name: policyName,
    table: tableName,
    command,
    permissive,
    roles,
    ...(usingExpr !== undefined ? { usingExpr } : {}),
    ...(withCheckExpr !== undefined ? { withCheckExpr } : {}),
    sourceFile,
  };
}

function analyzeFunctionTenantCheck(body: string): boolean {
  const hasContext = /current_setting\s*\(\s*'(?:app\.)?(?:tenant|org|organization|workspace)_id'/i.test(body)
    || /auth\.jwt\s*\(\s*\)\s*->>\s*'(?:tenant|org)_id'/i.test(body);
  if (!hasContext) return false;
  const hasCoalesceBypass = /coalesce\s*\(\s*current_setting\s*\(\s*'(?:app\.)?(?:tenant|org|organization|workspace)_id'/i.test(body);
  if (hasCoalesceBypass) return false;
  return /(?:tenant_id|org_id|organization_id|workspace_id)\s*=\s*[\s\S]*?current_setting/i.test(body)
    || /current_setting[\s\S]*?=\s*(?:tenant_id|org_id|organization_id|workspace_id)/i.test(body)
    || /(?:tenant_id|org_id)\s*=\s*v_(?:tenant|org)_id/i.test(body)
    || /v_(?:tenant|org)_id\s*:=\s*nullif\s*\(\s*current_setting/i.test(body);
}

function parseCreateFunction(stmt: string, sourceFile: string): SecurityDefinerFunctionSpec {
  const head = /^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)\s*\(/i.exec(stmt);
  if (!head || head[1] === undefined) {
    throw new Error(`${sourceFile}: malformed CREATE FUNCTION statement`);
  }
  const { name } = splitQualifiedName(head[1]);
  let body = '';
  let attrText = stmt;

  const dollarMatch = /\bAS\s+(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)([\s\S]*?)\1/i.exec(stmt);
  if (dollarMatch && dollarMatch[2] !== undefined) {
    body = dollarMatch[2];
    attrText = `${stmt.slice(0, dollarMatch.index)} ${stmt.slice(dollarMatch.index + dollarMatch[0].length)}`;
  } else {
    const singleMatch = /\bAS\s+'((?:''|[^'])*)'/i.exec(stmt);
    if (singleMatch && singleMatch[1] !== undefined) {
      body = singleMatch[1].replaceAll('\'\'', '\'');
      attrText = `${stmt.slice(0, singleMatch.index)} ${stmt.slice(singleMatch.index + singleMatch[0].length)}`;
    }
  }

  const securityDefiner = /\bSECURITY\s+DEFINER\b/i.test(attrText);
  const spMatch = /\bSET\s+search_path\s*(?:=|TO)\s*([^\n;]+)/i.exec(attrText);
  const searchPath = spMatch?.[1]?.trim();
  const hasSearchPath = searchPath !== undefined && searchPath.length > 0;
  const hasTenantCheck = analyzeFunctionTenantCheck(body);

  return {
    name,
    securityDefiner,
    hasSearchPath,
    ...(searchPath !== undefined ? { searchPath } : {}),
    hasTenantCheck,
    body,
    sourceFile,
  };
}

const KNOWN_SQL_STARTERS = new RegExp(
  '^(?:CREATE|ALTER|DROP|GRANT|REVOKE|SET|COMMENT|BEGIN|COMMIT|INSERT|'
  + 'UPDATE|DELETE|SELECT|DO|TRUNCATE|WITH|ANALYZE|VACUUM|REINDEX)\\b',
  'i',
);

export function parsePostgresSql(sql: string, sourceFile = '<inline>'): SqlParseResult {
  const statements = splitSqlStatements(sql, sourceFile);
  const tables = new Map<string, MutableTable>();
  const functions: SecurityDefinerFunctionSpec[] = [];

  for (const stmt of statements) {
    if (!KNOWN_SQL_STARTERS.test(stmt)) {
      throw new Error(`${sourceFile}: unrecognized or malformed SQL statement: ${stmt.slice(0, 48)}`);
    }
    if (/^CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\b/i.test(stmt)) {
      const parsed = parseCreateTable(stmt, sourceFile);
      const existing = tables.get(parsed.name);
      if (existing) {
        existing.columns = [...new Set([...existing.columns, ...parsed.columns])];
      } else {
        tables.set(parsed.name, {
          name: parsed.name,
          ...(parsed.schema !== undefined ? { schema: parsed.schema } : {}),
          columns: [...parsed.columns],
          rlsEnabled: parsed.rlsEnabled,
          rlsForced: parsed.rlsForced,
          policies: [],
          sourceFile,
        });
      }
    } else if (/^ALTER\s+TABLE\b/i.test(stmt)) {
      applyAlterTable(stmt, tables, sourceFile);
    } else if (/^CREATE\s+POLICY\b/i.test(stmt)) {
      const policy = parseCreatePolicy(stmt, sourceFile);
      let tbl = tables.get(policy.table);
      if (!tbl) {
        tbl = { name: policy.table, columns: [], rlsEnabled: false, rlsForced: false, policies: [], sourceFile };
        tables.set(policy.table, tbl);
      }
      tbl.policies.push(policy);
    } else if (/^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/i.test(stmt)) {
      functions.push(parseCreateFunction(stmt, sourceFile));
    }
  }

  return {
    tables: [...tables.values()].map((t): RlsTableSpec => ({
      name: t.name,
      ...(t.schema !== undefined ? { schema: t.schema } : {}),
      columns: t.columns,
      rlsEnabled: t.rlsEnabled,
      rlsForced: t.rlsForced,
      ...(t.nonBypassRole !== undefined ? { nonBypassRole: t.nonBypassRole } : {}),
      ...(t.tenantColumn !== undefined ? { tenantColumn: t.tenantColumn } : {}),
      policies: t.policies,
      ...(t.sourceFile !== undefined ? { sourceFile: t.sourceFile } : {}),
    })),
    functions,
  };
}

export function parseSqlDirectory(dirPath: string): SqlParseResult {
  if (!existsSync(dirPath)) throw new Error(`SQL directory does not exist: ${dirPath}`);
  if (!statSync(dirPath).isDirectory()) throw new Error(`Path is not a directory: ${dirPath}`);

  const sqlFiles = readdirSync(dirPath)
    .filter((f) => f.toLowerCase().endsWith('.sql'))
    .toSorted();
  if (sqlFiles.length === 0) throw new Error(`No .sql files found in directory: ${dirPath}`);

  const mergedTables = new Map<string, MutableTable>();
  const mergedFunctions: SecurityDefinerFunctionSpec[] = [];

  for (const file of sqlFiles) {
    const fullPath = join(dirPath, file);
    const parsed = parsePostgresSql(readFileSync(fullPath, 'utf8'), file);
    for (const t of parsed.tables) {
      const prev = mergedTables.get(t.name);
      if (!prev) {
        mergedTables.set(t.name, {
          name: t.name,
          ...(t.schema !== undefined ? { schema: t.schema } : {}),
          columns: [...t.columns],
          rlsEnabled: t.rlsEnabled,
          rlsForced: t.rlsForced,
          policies: [...t.policies],
          ...(t.sourceFile !== undefined ? { sourceFile: t.sourceFile } : {}),
        });
      } else {
        prev.columns = [...new Set([...prev.columns, ...t.columns])];
        if (t.rlsEnabled) prev.rlsEnabled = true;
        if (t.rlsForced) prev.rlsForced = true;
        prev.policies.push(...t.policies);
      }
    }
    mergedFunctions.push(...parsed.functions);
  }

  return {
    tables: [...mergedTables.values()],
    functions: mergedFunctions,
  };
}

// ---------- Symbolic SQL RLS Expression Parser & 3-Valued Evaluator ----------

type ExprTokenKind = 'ident' | 'string' | 'number' | 'op' | 'paren' | 'comma' | 'eof';
interface ExprToken {
  readonly kind: ExprTokenKind;
  readonly value: string;
}

type RlsExpr =
  | { readonly kind: 'lit'; readonly value: string | number | boolean | null }
  | { readonly kind: 'ident'; readonly name: string }
  | { readonly kind: 'call'; readonly name: string; readonly args: readonly RlsExpr[] }
  | { readonly kind: 'cast'; readonly expr: RlsExpr; readonly targetType: string }
  | { readonly kind: 'not'; readonly expr: RlsExpr }
  | { readonly kind: 'is'; readonly expr: RlsExpr; readonly check: 'null' | 'true' | 'false'; readonly negated: boolean }
  | { readonly kind: 'in'; readonly expr: RlsExpr; readonly list: readonly RlsExpr[]; readonly negated: boolean }
  | { readonly kind: 'binary'; readonly op: string; readonly left: RlsExpr; readonly right: RlsExpr }
  | { readonly kind: 'unknown'; readonly raw: string };

function tokenizeRlsExpr(src: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? '';
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '\'') {
      let j = i + 1;
      let val = '';
      let closed = false;
      while (j < src.length) {
        if (src[j] === '\'' && src[j + 1] === '\'') { val += '\''; j += 2; continue; }
        if (src[j] === '\'') { closed = true; j++; break; }
        val += src[j] ?? '';
        j++;
      }
      if (!closed) throw new Error(`unterminated string in RLS expression: ${src}`);
      tokens.push({ kind: 'string', value: val });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let val = '';
      while (j < src.length && src[j] !== '"') { val += src[j] ?? ''; j++; }
      if (src[j] !== '"') throw new Error(`unterminated identifier in RLS expression: ${src}`);
      tokens.push({ kind: 'ident', value: val.toLowerCase() });
      i = j + 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', value: ch });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' });
      i++;
      continue;
    }
    const three = src.slice(i, i + 3);
    if (three === '->>') {
      tokens.push({ kind: 'op', value: '->>' });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['<>', '!=', '<=', '>=', '||', '::', '->'].includes(two)) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (['=', '<', '>'].includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j] ?? '')) j++;
      tokens.push({ kind: 'number', value: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_.$]/.test(src[j] ?? '')) j++;
      tokens.push({ kind: 'ident', value: src.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    throw new Error(`unexpected token '${ch}' in RLS expression: ${src}`);
  }
  tokens.push({ kind: 'eof', value: '' });
  return tokens;
}

class RlsExprParser {
  private readonly tokens: readonly ExprToken[];
  private pos = 0;

  constructor(tokens: readonly ExprToken[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): ExprToken {
    return this.tokens[this.pos + offset] ?? { kind: 'eof', value: '' };
  }

  private consume(): ExprToken {
    const tok = this.peek();
    this.pos++;
    return tok;
  }

  private matchWord(word: string): boolean {
    const t = this.peek();
    if (t.kind === 'ident' && t.value === word) {
      this.pos++;
      return true;
    }
    return false;
  }

  parse(): RlsExpr {
    const expr = this.parseOr();
    if (this.peek().kind !== 'eof') {
      throw new Error(`unexpected trailing token '${this.peek().value}' in RLS expression`);
    }
    return expr;
  }

  private parseOr(): RlsExpr {
    let left = this.parseAnd();
    while (this.matchWord('or')) {
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'or', left, right };
    }
    return left;
  }

  private parseAnd(): RlsExpr {
    let left = this.parseNot();
    while (this.matchWord('and')) {
      const right = this.parseNot();
      left = { kind: 'binary', op: 'and', left, right };
    }
    return left;
  }

  private parseNot(): RlsExpr {
    if (this.matchWord('not')) {
      return { kind: 'not', expr: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): RlsExpr {
    let left = this.parseConcat();
    if (this.matchWord('is')) {
      const negated = this.matchWord('not');
      if (this.matchWord('distinct')) {
        if (!this.matchWord('from')) throw new Error('expected FROM after IS DISTINCT');
        const right = this.parseConcat();
        return { kind: 'binary', op: negated ? 'is_not_distinct' : 'is_distinct', left, right };
      }
      if (this.matchWord('null')) return { kind: 'is', expr: left, check: 'null', negated };
      if (this.matchWord('true')) return { kind: 'is', expr: left, check: 'true', negated };
      if (this.matchWord('false')) return { kind: 'is', expr: left, check: 'false', negated };
      throw new Error(`expected NULL/TRUE/FALSE after IS, got '${this.peek().value}'`);
    }
    const negatedOp = this.matchWord('not');
    if (this.matchWord('in')) {
      if (this.peek().kind !== 'paren' || this.peek().value !== '(') throw new Error('expected ( after IN');
      this.consume();
      const list: RlsExpr[] = [];
      if (!(this.peek().kind === 'paren' && this.peek().value === ')')) {
        list.push(this.parseOr());
        while (this.peek().kind === 'comma') {
          this.consume();
          list.push(this.parseOr());
        }
      }
      if (this.peek().kind !== 'paren' || this.peek().value !== ')') throw new Error('expected ) closing IN');
      this.consume();
      return { kind: 'in', expr: left, list, negated: negatedOp };
    }
    if (this.matchWord('like') || this.matchWord('ilike')) {
      const opWord = (this.tokens[this.pos - 1]?.value ?? 'like');
      const right = this.parseConcat();
      const cmp: RlsExpr = { kind: 'binary', op: opWord, left, right };
      return negatedOp ? { kind: 'not', expr: cmp } : cmp;
    }
    if (negatedOp) throw new Error('unexpected NOT in comparison');

    const tok = this.peek();
    if (tok.kind === 'op' && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(tok.value)) {
      this.consume();
      const right = this.parseConcat();
      left = { kind: 'binary', op: tok.value === '!=' ? '<>' : tok.value, left, right };
    }
    return left;
  }

  private parseConcat(): RlsExpr {
    let left = this.parsePostfix();
    while (this.peek().kind === 'op' && (this.peek().value === '||' || this.peek().value === '->>' || this.peek().value === '->')) {
      const op = this.consume().value;
      const right = this.parsePostfix();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parsePostfix(): RlsExpr {
    let expr = this.parsePrimary();
    while (this.peek().kind === 'op' && this.peek().value === '::') {
      this.consume();
      const typeTok = this.consume();
      if (typeTok.kind !== 'ident') throw new Error(`expected type name after ::, got '${typeTok.value}'`);
      expr = { kind: 'cast', expr, targetType: typeTok.value };
    }
    return expr;
  }

  private parsePrimary(): RlsExpr {
    const tok = this.peek();
    if (tok.kind === 'paren' && tok.value === '(') {
      this.consume();
      const inner = this.parseOr();
      if (this.peek().kind !== 'paren' || this.peek().value !== ')') {
        throw new Error('expected closing parenthesis in RLS expression');
      }
      this.consume();
      return inner;
    }
    if (tok.kind === 'string') {
      this.consume();
      return { kind: 'lit', value: tok.value };
    }
    if (tok.kind === 'number') {
      this.consume();
      return { kind: 'lit', value: Number(tok.value) };
    }
    if (tok.kind === 'ident') {
      this.consume();
      if (tok.value === 'true') return { kind: 'lit', value: true };
      if (tok.value === 'false') return { kind: 'lit', value: false };
      if (tok.value === 'null') return { kind: 'lit', value: null };
      if (tok.value === 'exists' && this.peek().kind === 'paren' && this.peek().value === '(') {
        this.consume();
        let depth = 1;
        const rawParts: string[] = [];
        while (depth > 0 && this.peek().kind !== 'eof') {
          const t = this.consume();
          if (t.kind === 'paren' && t.value === '(') depth++;
          else if (t.kind === 'paren' && t.value === ')') depth--;
          if (depth > 0) rawParts.push(t.value);
        }
        return { kind: 'unknown', raw: `exists(${rawParts.join(' ')})` };
      }
      if (tok.value === 'cast' && this.peek().kind === 'paren' && this.peek().value === '(') {
        this.consume();
        const inner = this.parseOr();
        if (!this.matchWord('as')) throw new Error('expected AS inside CAST(...)');
        const typeTok = this.consume();
        if (this.peek().kind !== 'paren' || this.peek().value !== ')') throw new Error('expected ) closing CAST');
        this.consume();
        return { kind: 'cast', expr: inner, targetType: typeTok.value };
      }
      if (this.peek().kind === 'paren' && this.peek().value === '(') {
        this.consume();
        const args: RlsExpr[] = [];
        if (!(this.peek().kind === 'paren' && this.peek().value === ')')) {
          args.push(this.parseOr());
          while (this.peek().kind === 'comma') {
            this.consume();
            args.push(this.parseOr());
          }
        }
        if (this.peek().kind !== 'paren' || this.peek().value !== ')') {
          throw new Error(`expected ) closing function call ${tok.value}`);
        }
        this.consume();
        return { kind: 'call', name: tok.value, args };
      }
      return { kind: 'ident', name: tok.value };
    }
    throw new Error(`unexpected token '${tok.value}' in RLS expression`);
  }
}

function parseRlsExpr(src: string): RlsExpr {
  const tokens = tokenizeRlsExpr(src);
  return new RlsExprParser(tokens).parse();
}

type EvalVal = string | number | boolean | null;

interface EvalEnv {
  readonly settings: Readonly<Record<string, string | null>>;
  readonly row: Readonly<Record<string, string | boolean | null>>;
  readonly role: string;
}

function matchSqlLike(value: string, pattern: string, caseInsensitive: boolean): boolean {
  const target = caseInsensitive ? value.toLowerCase() : value;
  const pat = caseInsensitive ? pattern.toLowerCase() : pattern;
  const escaped = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`).test(target);
}

function evalCast(val: EvalVal, targetType: string): EvalVal {
  if (val === null) return null;
  if (targetType === 'uuid') {
    const s = String(val).trim();
    return s === '' ? null : s;
  }
  if (targetType === 'text' || targetType === 'varchar' || targetType === 'character') return String(val);
  if (targetType === 'int' || targetType === 'int4' || targetType === 'integer' || targetType === 'bigint') {
    const n = Number(val);
    return Number.isNaN(n) ? null : n;
  }
  if (targetType === 'bool' || targetType === 'boolean') {
    if (typeof val === 'boolean') return val;
    if (val === 'true' || val === 't' || val === '1') return true;
    if (val === 'false' || val === 'f' || val === '0') return false;
    return null;
  }
  return val;
}

function evalCall(name: string, args: readonly EvalVal[], env: EvalEnv): EvalVal {
  if (name === 'current_setting') {
    const key = typeof args[0] === 'string' ? args[0].toLowerCase() : '';
    const v = env.settings[key];
    return v === undefined ? null : v;
  }
  if (name === 'coalesce') {
    for (const a of args) if (a !== null) return a;
    return null;
  }
  if (name === 'nullif') {
    const a = args[0] ?? null;
    const b = args[1] ?? null;
    if (a === null) return null;
    return a === b ? null : a;
  }
  if (name === 'lower') return typeof args[0] === 'string' ? args[0].toLowerCase() : null;
  if (name === 'upper') return typeof args[0] === 'string' ? args[0].toUpperCase() : null;
  if (name === 'trim' || name === 'btrim') return typeof args[0] === 'string' ? args[0].trim() : null;
  if (name === 'auth.jwt') return '__jwt__';
  if (name === 'auth.uid') return env.settings['app.user_id'] ?? null;
  return null;
}

function evalRlsExpr(expr: RlsExpr, env: EvalEnv): EvalVal {
  switch (expr.kind) {
    case 'lit':
      return expr.value;
    case 'ident': {
      if (expr.name === 'current_user' || expr.name === 'session_user') return env.role;
      const bare = expr.name.includes('.') ? (expr.name.split('.').at(-1) ?? expr.name) : expr.name;
      const val = env.row[bare];
      return val === undefined ? null : val;
    }
    case 'cast':
      return evalCast(evalRlsExpr(expr.expr, env), expr.targetType);
    case 'call': {
      const evaluated = expr.args.map((a) => evalRlsExpr(a, env));
      return evalCall(expr.name, evaluated, env);
    }
    case 'not': {
      const v = evalRlsExpr(expr.expr, env);
      return typeof v === 'boolean' ? !v : null;
    }
    case 'is': {
      const v = evalRlsExpr(expr.expr, env);
      let res = false;
      if (expr.check === 'null') res = v === null;
      else if (expr.check === 'true') res = v === true;
      else res = v === false;
      return expr.negated ? !res : res;
    }
    case 'in': {
      const left = evalRlsExpr(expr.expr, env);
      if (left === null) return null;
      let sawNull = false;
      for (const item of expr.list) {
        const rv = evalRlsExpr(item, env);
        if (rv === null) sawNull = true;
        else if (left === rv) return !expr.negated;
      }
      return sawNull ? null : expr.negated;
    }
    case 'binary': {
      if (expr.op === 'and') {
        const l = evalRlsExpr(expr.left, env);
        const r = evalRlsExpr(expr.right, env);
        if (l === false || r === false) return false;
        if (l === true && r === true) return true;
        return null;
      }
      if (expr.op === 'or') {
        const l = evalRlsExpr(expr.left, env);
        const r = evalRlsExpr(expr.right, env);
        if (l === true || r === true) return true;
        if (l === false && r === false) return false;
        return null;
      }
      const l = evalRlsExpr(expr.left, env);
      const r = evalRlsExpr(expr.right, env);
      if (expr.op === '->>' || expr.op === '->') {
        if (l === '__jwt__' && typeof r === 'string') {
          const k = r.toLowerCase();
          return env.settings[`app.${k}`] ?? env.settings[k] ?? null;
        }
        return null;
      }
      if (expr.op === 'is_distinct') return l !== r;
      if (expr.op === 'is_not_distinct') return l === r;
      if (l === null || r === null) return null;
      if (expr.op === '||') return `${String(l)}${String(r)}`;
      if (expr.op === '=') return l === r;
      if (expr.op === '<>') return l !== r;
      if (expr.op === '<') return l < r;
      if (expr.op === '<=') return l <= r;
      if (expr.op === '>') return l > r;
      if (expr.op === '>=') return l >= r;
      if (expr.op === 'like') return matchSqlLike(String(l), String(r), false);
      if (expr.op === 'ilike') return matchSqlLike(String(l), String(r), true);
      return null;
    }
    case 'unknown':
      // Fail-closed: an unverified subquery could permit cross-tenant access in symbolic checking.
      return true;
    default:
      return null;
  }
}

interface AstMetadata {
  readonly stringLiterals: Set<string>;
  readonly referencedColumns: Set<string>;
  readonly settingKeys: Set<string>;
}

function collectAstMetadata(expr: RlsExpr, out: AstMetadata): void {
  switch (expr.kind) {
    case 'lit':
      if (typeof expr.value === 'string') out.stringLiterals.add(expr.value);
      return;
    case 'ident': {
      if (expr.name !== 'current_user' && expr.name !== 'session_user') {
        const bare = expr.name.includes('.') ? (expr.name.split('.').at(-1) ?? expr.name) : expr.name;
        out.referencedColumns.add(bare);
      }
      return;
    }
    case 'cast':
    case 'not':
    case 'is':
      collectAstMetadata(expr.expr, out);
      return;
    case 'in':
      collectAstMetadata(expr.expr, out);
      for (const item of expr.list) collectAstMetadata(item, out);
      return;
    case 'binary':
      collectAstMetadata(expr.left, out);
      collectAstMetadata(expr.right, out);
      return;
    case 'call':
      if (expr.name === 'current_setting' && expr.args[0]?.kind === 'lit' && typeof expr.args[0].value === 'string') {
        out.settingKeys.add(expr.args[0].value.toLowerCase());
      } else {
        for (const a of expr.args) collectAstMetadata(a, out);
      }
      return;
    case 'unknown':
      return;
    default:
      return;
  }
}

function evaluateTableCommandRls(
  table: RlsTableSpec,
  command: Exclude<RlsCommand, 'ALL'>,
  env: EvalEnv,
  useCheckClause: boolean,
): { readonly allowed: boolean; readonly matchedPolicy?: RlsPolicySpec; readonly expression?: string } {
  const applicable = table.policies.filter((p) => p.command === 'ALL' || p.command === command);
  if (applicable.length === 0) return { allowed: false };

  const permissive = applicable.filter((p) => p.permissive);
  const restrictive = applicable.filter((p) => !p.permissive);
  if (permissive.length === 0) return { allowed: false };

  const evalPolicy = (p: RlsPolicySpec): { readonly ok: boolean; readonly exprText?: string } => {
    const raw = useCheckClause ? (p.withCheckExpr ?? (p.command === 'INSERT' ? undefined : p.usingExpr)) : p.usingExpr;
    if (raw === undefined) return { ok: false };
    const ast = parseRlsExpr(raw);
    return { ok: evalRlsExpr(ast, env) === true, exprText: raw };
  };

  let permissiveMatch: { readonly policy: RlsPolicySpec; readonly exprText?: string } | undefined;
  for (const p of permissive) {
    const res = evalPolicy(p);
    if (res.ok) {
      permissiveMatch = { policy: p, ...(res.exprText !== undefined ? { exprText: res.exprText } : {}) };
      break;
    }
  }
  if (!permissiveMatch) return { allowed: false };

  for (const p of restrictive) {
    const res = evalPolicy(p);
    if (!res.ok) return { allowed: false };
  }
  return {
    allowed: true,
    matchedPolicy: permissiveMatch.policy,
    ...(permissiveMatch.exprText !== undefined ? { expression: permissiveMatch.exprText } : {}),
  };
}

function makeSettings(tenantValue: string | null, extraKeys: ReadonlySet<string>): Record<string, string | null> {
  const s: Record<string, string | null> = {
    'app.tenant_id': tenantValue,
    'app.org_id': tenantValue,
    'app.organization_id': tenantValue,
    'app.workspace_id': tenantValue,
    'tenant_id': tenantValue,
    'org_id': tenantValue,
  };
  for (const k of extraKeys) {
    if (/(?:tenant|org|workspace|account)/.test(k)) s[k] = tenantValue;
  }
  return s;
}

function buildSymbolicRows(
  tenantCol: string,
  tenantValues: readonly (string | null)[],
  extraColumns: ReadonlySet<string>,
): Record<string, string | boolean | null>[] {
  const otherCols = [...extraColumns].filter((c) => c !== tenantCol).slice(0, 3);
  const rows: Record<string, string | boolean | null>[] = [];
  for (const tv of tenantValues) {
    if (otherCols.length === 0) {
      rows.push({ [tenantCol]: tv });
      continue;
    }
    const combos = 1 << otherCols.length;
    for (let mask = 0; mask < combos; mask++) {
      const row: Record<string, string | boolean | null> = { [tenantCol]: tv };
      for (let bit = 0; bit < otherCols.length; bit++) {
        const col = otherCols[bit];
        if (col !== undefined) row[col] = Boolean((mask >> bit) & 1);
      }
      rows.push(row);
    }
  }
  return rows;
}

// ---------- Invariant 1: Cross-Tenant Isolation ----------

function sharesEntry(allowed: readonly string[] | undefined, assigned: readonly string[]): boolean {
  if (allowed === undefined) return true;
  const set = new Set(assigned);
  return allowed.some((entry) => set.has(entry));
}

function checkCrossTenantIsolation(
  model: AuthzModel,
  tenants: readonly [string, string],
): { readonly result: InvariantResult; readonly witnesses: CounterexampleWitness[] } {
  const [tenantA, tenantB] = tenants;
  const witnesses: CounterexampleWitness[] = [];
  let checkedStates = 0;

  for (const table of model.tables ?? []) {
    const tenantCol = detectTenantColumn(table);
    if (tenantCol === undefined) continue;

    if (!table.rlsEnabled) {
      checkedStates++;
      witnesses.push({
        invariant: 'cross-tenant-isolation',
        summary: `Table '${table.name}' has tenant column '${tenantCol}' but ROW LEVEL SECURITY is disabled`,
        principal: `actor@${tenantA}`,
        tenant: tenantA,
        targetTenant: tenantB,
        table: table.name,
        action: 'SELECT',
        row: { [tenantCol]: tenantB },
      });
      continue;
    }

    const meta: AstMetadata = { stringLiterals: new Set(), referencedColumns: new Set(), settingKeys: new Set() };
    for (const p of table.policies) {
      if (p.usingExpr !== undefined) collectAstMetadata(parseRlsExpr(p.usingExpr), meta);
      if (p.withCheckExpr !== undefined) collectAstMetadata(parseRlsExpr(p.withCheckExpr), meta);
    }
    const settings = makeSettings(tenantA, meta.settingKeys);
    const symbolicRows = buildSymbolicRows(tenantCol, [tenantB], meta.referencedColumns);

    for (const cmd of SQL_COMMANDS) {
      const checkModes: readonly boolean[] = cmd === 'INSERT' ? [true] : cmd === 'UPDATE' ? [false, true] : [false];
      let reportedForCmd = false;
      for (const useCheck of checkModes) {
        if (reportedForCmd) break;
        for (const row of symbolicRows) {
          checkedStates++;
          const evalRes = evaluateTableCommandRls(table, cmd, { settings, row, role: 'authenticated' }, useCheck);
          if (evalRes.allowed) {
            witnesses.push({
              invariant: 'cross-tenant-isolation',
              summary: `Cross-tenant ${cmd} allowed on '${table.name}' via policy '${evalRes.matchedPolicy?.name ?? 'unknown'}'`,
              principal: `actor@${tenantA}`,
              role: 'authenticated',
              tenant: tenantA,
              targetTenant: tenantB,
              table: table.name,
              ...(evalRes.matchedPolicy !== undefined ? { policy: evalRes.matchedPolicy.name } : {}),
              action: cmd,
              clause: useCheck ? 'WITH CHECK' : 'USING',
              ...(evalRes.expression !== undefined ? { expression: evalRes.expression } : {}),
              sessionContext: { 'app.tenant_id': tenantA },
              row,
            });
            reportedForCmd = true;
            break;
          }
        }
      }
    }
  }

  for (const fn of model.functions ?? []) {
    if (!fn.securityDefiner) continue;
    checkedStates++;
    const problems: string[] = [];
    if (!fn.hasSearchPath) problems.push('missing SET search_path');
    if (!fn.hasTenantCheck) problems.push('missing tenant isolation check');
    if (problems.length > 0) {
      witnesses.push({
        invariant: 'cross-tenant-isolation',
        summary: `SECURITY DEFINER function '${fn.name}' can bypass RLS (${problems.join('; ')})`,
        principal: `actor@${tenantA}`,
        tenant: tenantA,
        targetTenant: tenantB,
        fn: fn.name,
        action: 'EXECUTE',
        clause: 'BODY',
      });
    }
  }

  const principals = model.principals ?? [];
  const rules = model.abacRules ?? [];
  for (const principal of principals) {
    const otherTenant = principal.tenant === tenantA ? tenantB : tenantA;
    for (const rule of rules) {
      if (rule.effect !== 'allow') continue;
      const ruleMatchesActor = sharesEntry(rule.roles, principal.roles);
      if (!ruleMatchesActor) continue;
      for (const action of rule.actions) {
        checkedStates++;
        const hasDeny = rules.some((d) =>
          d.effect === 'deny'
          && d.resource === rule.resource
          && d.actions.includes(action)
          && sharesEntry(d.roles, principal.roles));
        if (hasDeny) continue;
        const condSafe = rule.tenantScoped === true
          || (rule.condition !== undefined && /principal\.tenant\s*===\s*resource\.tenant|principal\.tenant\s*==\s*resource\.tenant/i.test(rule.condition));
        if (!condSafe) {
          witnesses.push({
            invariant: 'cross-tenant-isolation',
            summary: `ABAC rule '${rule.id}' allows principal '${principal.id}' (${principal.tenant}) to '${action}' on '${rule.resource}' in '${otherTenant}'`,
            principal: principal.id,
            ...(principal.roles[0] !== undefined ? { role: principal.roles[0] } : {}),
            tenant: principal.tenant,
            targetTenant: otherTenant,
            action,
            ...(rule.condition !== undefined ? { expression: rule.condition } : {}),
          });
        }
      }
    }
  }

  const status: AuthzVerdict = witnesses.length === 0 ? 'PROVED' : 'REFUTED';
  return {
    result: {
      id: 'cross-tenant-isolation',
      status,
      checkedStates,
      violationCount: witnesses.length,
      summary: status === 'PROVED'
        ? `Cross-tenant isolation proved across ${checkedStates} symbolic state(s)`
        : `${witnesses.length} cross-tenant isolation violation(s) found`,
    },
    witnesses,
  };
}

// ---------- Invariant 2: No Privilege Escalation ----------

function buildRoleGraph(model: AuthzModel): {
  readonly rolesByName: Map<string, AuthzRole>;
  readonly edges: Map<string, Set<string>>;
} {
  const rolesByName = new Map<string, AuthzRole>();
  const edges = new Map<string, Set<string>>();

  const ensureEdgeSet = (name: string): Set<string> => {
    let set = edges.get(name);
    if (!set) {
      set = new Set();
      edges.set(name, set);
    }
    return set;
  };

  for (const role of model.roles ?? []) {
    rolesByName.set(role.name, role);
    const out = ensureEdgeSet(role.name);
    for (const target of [...(role.grants ?? []), ...(role.canGrantRoles ?? []), ...(role.delegatesTo ?? [])]) {
      out.add(target);
    }
    for (const cap of role.capabilities) {
      const m = /^role:(?:grant|assign):(.+)$/.exec(cap);
      if (m && m[1] !== undefined) {
        if (m[1] === '*') {
          for (const anyRole of model.roles ?? []) out.add(anyRole.name);
        } else {
          out.add(m[1]);
        }
      }
    }
  }
  for (const del of model.delegations ?? []) {
    ensureEdgeSet(del.fromRole).add(del.toRole);
  }
  return { rolesByName, edges };
}

function reachableRolesWithPaths(startRole: string, edges: ReadonlyMap<string, ReadonlySet<string>>): Map<string, readonly string[]> {
  const paths = new Map<string, readonly string[]>([[startRole, [startRole]]]);
  const queue: string[] = [startRole];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    const curPath = paths.get(cur) ?? [cur];
    for (const next of [...(edges.get(cur) ?? [])].toSorted()) {
      if (!paths.has(next)) {
        paths.set(next, [...curPath, next]);
        queue.push(next);
      }
    }
  }
  return paths;
}

function checkNoPrivilegeEscalation(model: AuthzModel): {
  readonly result: InvariantResult;
  readonly witnesses: CounterexampleWitness[];
} {
  const privCaps = new Set(model.privilegedCapabilities ?? DEFAULT_PRIVILEGED_CAPS);
  const elevatedTargets = new Set(model.privilegedRoles ?? []);
  const { rolesByName, edges } = buildRoleGraph(model);
  const witnesses: CounterexampleWitness[] = [];
  let checkedStates = 0;

  const elevatedCapabilityOf = (target: string): string | undefined => {
    const spec = rolesByName.get(target);
    if (spec) {
      for (const cap of spec.capabilities) {
        if (privCaps.has(cap)) return cap;
      }
    }
    if (elevatedTargets.has(target) || DEFAULT_ELEVATED_TARGETS.has(target.toLowerCase())) {
      return target;
    }
    return undefined;
  };

  for (const spec of model.roles ?? []) {
    if (elevatedCapabilityOf(spec.name) !== undefined) continue;
    const reachable = reachableRolesWithPaths(spec.name, edges);
    for (const [targetName, path] of reachable) {
      checkedStates++;
      if (targetName === spec.name) continue;
      const reachedCap = elevatedCapabilityOf(targetName);
      if (reachedCap !== undefined) {
        witnesses.push({
          invariant: 'no-privilege-escalation',
          summary: `Lower-privilege role '${spec.name}' escalates to '${targetName}' (${reachedCap}) via ${path.join(' -> ')}`,
          role: spec.name,
          rolePath: path,
          capability: reachedCap,
        });
        break;
      }
    }
  }

  for (const principal of model.principals ?? []) {
    const assigned = principal.roles;
    const directlyElevated = assigned.some((name) => elevatedCapabilityOf(name) !== undefined);
    if (directlyElevated) continue;
    for (const startName of assigned) {
      const reachable = reachableRolesWithPaths(startName, edges);
      let found = false;
      for (const [targetName, path] of reachable) {
        checkedStates++;
        if (targetName === startName) continue;
        const reachedCap = elevatedCapabilityOf(targetName);
        if (reachedCap !== undefined) {
          witnesses.push({
            invariant: 'no-privilege-escalation',
            summary: `Principal '${principal.id}' escalates from '${startName}' to '${targetName}' (${reachedCap}) via ${path.join(' -> ')}`,
            principal: principal.id,
            tenant: principal.tenant,
            role: startName,
            rolePath: path,
            capability: reachedCap,
          });
          found = true;
          break;
        }
      }
      if (found) break;
    }
  }

  const status: AuthzVerdict = witnesses.length === 0 ? 'PROVED' : 'REFUTED';
  return {
    result: {
      id: 'no-privilege-escalation',
      status,
      checkedStates,
      violationCount: witnesses.length,
      summary: status === 'PROVED'
        ? `No privilege escalation reachable across ${checkedStates} role-graph state(s)`
        : `${witnesses.length} privilege escalation path(s) found`,
    },
    witnesses,
  };
}

// ---------- Invariant 3: RLS Mandatory on Sensitive Tables ----------

function policyHasTenantScoping(policy: RlsPolicySpec, tenantCol: string | undefined): boolean {
  const exprText = policy.usingExpr ?? policy.withCheckExpr;
  if (exprText === undefined) return false;
  const ast = parseRlsExpr(exprText);
  const meta: AstMetadata = { stringLiterals: new Set(), referencedColumns: new Set(), settingKeys: new Set() };
  collectAstMetadata(ast, meta);

  const settingsA = makeSettings('tenant_a', meta.settingKeys);
  const col = tenantCol ?? 'tenant_id';
  const sameTenantOk = evalRlsExpr(ast, { settings: settingsA, row: { [col]: 'tenant_a' }, role: 'authenticated' }) === true;
  const crossTenantDenied = evalRlsExpr(ast, { settings: settingsA, row: { [col]: 'tenant_b' }, role: 'authenticated' }) !== true;
  return sameTenantOk && crossTenantDenied;
}

function checkRlsMandatoryOnSensitiveTables(model: AuthzModel): {
  readonly result: InvariantResult;
  readonly witnesses: CounterexampleWitness[];
} {
  const witnesses: CounterexampleWitness[] = [];
  let checkedStates = 0;

  for (const table of model.tables ?? []) {
    const reasons = findSensitiveReasons(table);
    if (reasons.length === 0) continue;
    checkedStates++;
    const tenantCol = detectTenantColumn(table);
    const missing: string[] = [];

    if (!table.rlsEnabled) missing.push('ENABLE ROW LEVEL SECURITY');
    if (!table.rlsForced && table.nonBypassRole !== true) missing.push('FORCE ROW LEVEL SECURITY');

    const hasScopedPolicy = table.policies.some((p) => policyHasTenantScoping(p, tenantCol));
    if (!hasScopedPolicy) missing.push('non-permissive tenant-scoped RLS policy');

    if (missing.length > 0) {
      witnesses.push({
        invariant: 'rls-mandatory-on-sensitive-tables',
        summary: `Sensitive table '${table.name}' (${reasons.join(', ')}) is missing: ${missing.join(', ')}`,
        table: table.name,
        clause: 'POLICY',
      });
    }
  }

  const status: AuthzVerdict = witnesses.length === 0 ? 'PROVED' : 'REFUTED';
  return {
    result: {
      id: 'rls-mandatory-on-sensitive-tables',
      status,
      checkedStates,
      violationCount: witnesses.length,
      summary: status === 'PROVED'
        ? `Mandatory RLS verified on ${checkedStates} sensitive table(s)`
        : `${witnesses.length} sensitive table(s) missing mandatory RLS controls`,
    },
    witnesses,
  };
}

// ---------- Invariant 4: Fail-Closed Missing Context ----------

function checkFailClosedMissingContext(
  model: AuthzModel,
  tenants: readonly [string, string],
): { readonly result: InvariantResult; readonly witnesses: CounterexampleWitness[] } {
  const [tenantA, tenantB] = tenants;
  const witnesses: CounterexampleWitness[] = [];
  let checkedStates = 0;

  const missingContextValues: readonly (string | null)[] = [null, ''];

  for (const table of model.tables ?? []) {
    const tenantCol = detectTenantColumn(table) ?? 'tenant_id';
    for (const policy of table.policies) {
      const clauses: { readonly label: 'USING' | 'WITH CHECK'; readonly expr: string }[] = [];
      if (policy.usingExpr !== undefined) clauses.push({ label: 'USING', expr: policy.usingExpr });
      if (policy.withCheckExpr !== undefined) clauses.push({ label: 'WITH CHECK', expr: policy.withCheckExpr });

      for (const clause of clauses) {
        const ast = parseRlsExpr(clause.expr);
        const meta: AstMetadata = { stringLiterals: new Set(), referencedColumns: new Set(), settingKeys: new Set() };
        collectAstMetadata(ast, meta);

        const rowTenantDomain: (string | null)[] = [...new Set([tenantA, tenantB, '', ...meta.stringLiterals])];
        const rows = buildSymbolicRows(tenantCol, rowTenantDomain, meta.referencedColumns);

        let refuted = false;
        for (const missingVal of missingContextValues) {
          if (refuted) break;
          const settings = makeSettings(missingVal, meta.settingKeys);
          for (const row of rows) {
            checkedStates++;
            if (evalRlsExpr(ast, { settings, row, role: 'authenticated' }) === true) {
              const ctxLabel = missingVal === null ? 'NULL' : "''";
              witnesses.push({
                invariant: 'fail-closed-missing-context',
                summary: `Policy '${policy.name}' on '${table.name}' (${clause.label}) evaluates TRUE when app.tenant_id is ${ctxLabel}`,
                table: table.name,
                policy: policy.name,
                action: policy.command,
                clause: clause.label,
                expression: clause.expr,
                sessionContext: { 'app.tenant_id': missingVal },
                row,
              });
              refuted = true;
              break;
            }
          }
        }
      }
    }
  }

  const status: AuthzVerdict = witnesses.length === 0 ? 'PROVED' : 'REFUTED';
  return {
    result: {
      id: 'fail-closed-missing-context',
      status,
      checkedStates,
      violationCount: witnesses.length,
      summary: status === 'PROVED'
        ? `All RLS predicates fail closed under NULL/empty context (${checkedStates} state(s))`
        : `${witnesses.length} RLS predicate(s) fail open under NULL/empty session context`,
    },
    witnesses,
  };
}

// ---------- Invariant 5: Separation of Duties ----------

function discoverSodRules(model: AuthzModel): SodRuleSpec[] {
  const byKey = new Map<string, SodRuleSpec>();
  for (const r of model.separationOfDuties ?? []) {
    byKey.set(`${r.initiateCapability}|${r.approveCapability}`, r);
  }
  const allCaps = new Set<string>();
  for (const role of model.roles ?? []) {
    for (const c of role.capabilities) allCaps.add(c);
  }
  for (const def of DEFAULT_SOD_PAIRS) {
    if (allCaps.has(def.initiateCapability) && allCaps.has(def.approveCapability)) {
      const key = `${def.initiateCapability}|${def.approveCapability}`;
      if (!byKey.has(key)) byKey.set(key, def);
    }
  }
  for (const cap of allCaps) {
    if (cap.endsWith(':initiate')) {
      const prefix = cap.slice(0, -':initiate'.length);
      const approve = `${prefix}:approve`;
      if (allCaps.has(approve)) {
        const key = `${cap}|${approve}`;
        if (!byKey.has(key)) {
          byKey.set(key, { id: `sod-${prefix}`, action: prefix, initiateCapability: cap, approveCapability: approve });
        }
      }
    }
  }
  return [...byKey.values()];
}

function checkSeparationOfDuties(model: AuthzModel): {
  readonly result: InvariantResult;
  readonly witnesses: CounterexampleWitness[];
} {
  const sodRules = discoverSodRules(model);
  const { rolesByName, edges } = buildRoleGraph(model);
  const witnesses: CounterexampleWitness[] = [];
  let checkedStates = 0;

  const capsReachableFromRoles = (startRoles: readonly string[]): {
    readonly caps: Set<string>;
    readonly capPaths: Map<string, readonly string[]>;
  } => {
    const caps = new Set<string>();
    const capPaths = new Map<string, readonly string[]>();
    for (const sr of startRoles) {
      const reached = reachableRolesWithPaths(sr, edges);
      for (const [roleName, path] of reached) {
        const r = rolesByName.get(roleName);
        if (!r) continue;
        for (const c of r.capabilities) {
          caps.add(c);
          if (!capPaths.has(c)) capPaths.set(c, path);
        }
      }
    }
    return { caps, capPaths };
  };

  for (const rule of sodRules) {
    for (const principal of model.principals ?? []) {
      checkedStates++;
      const { caps, capPaths } = capsReachableFromRoles(principal.roles);
      if (caps.has(rule.initiateCapability) && caps.has(rule.approveCapability)) {
        const initPath = capPaths.get(rule.initiateCapability) ?? [];
        const appPath = capPaths.get(rule.approveCapability) ?? [];
        const combinedPath = [...new Set([...initPath, ...appPath])];
        witnesses.push({
          invariant: 'separation-of-duties',
          summary: `Principal '${principal.id}' can both '${rule.initiateCapability}' and '${rule.approveCapability}' for '${rule.action}'`,
          principal: principal.id,
          tenant: principal.tenant,
          rolePath: combinedPath,
          action: rule.action,
          capability: `${rule.initiateCapability}+${rule.approveCapability}`,
        });
      }
    }

    for (const role of model.roles ?? []) {
      checkedStates++;
      const { caps, capPaths } = capsReachableFromRoles([role.name]);
      if (caps.has(rule.initiateCapability) && caps.has(rule.approveCapability)) {
        const initPath = capPaths.get(rule.initiateCapability) ?? [role.name];
        const appPath = capPaths.get(rule.approveCapability) ?? [role.name];
        const combinedPath = [...new Set([...initPath, ...appPath])];
        witnesses.push({
          invariant: 'separation-of-duties',
          summary: `Role '${role.name}' holds both '${rule.initiateCapability}' and '${rule.approveCapability}' for '${rule.action}'`,
          role: role.name,
          rolePath: combinedPath,
          action: rule.action,
          capability: `${rule.initiateCapability}+${rule.approveCapability}`,
        });
      }
    }
  }

  const status: AuthzVerdict = witnesses.length === 0 ? 'PROVED' : 'REFUTED';
  return {
    result: {
      id: 'separation-of-duties',
      status,
      checkedStates,
      violationCount: witnesses.length,
      summary: status === 'PROVED'
        ? `Separation of duties holds across ${checkedStates} actor/role state(s)`
        : `${witnesses.length} separation-of-duties violation(s) found`,
    },
    witnesses,
  };
}

// ---------- Model Validation, Merging & Top-Level Prover ----------

function readString(obj: Record<string, unknown>, field: string, ctx: string): string {
  const v = obj[field];
  if (typeof v !== 'string') throw new Error(`${ctx}.${field} must be a string`);
  return v;
}

function readOptString(obj: Record<string, unknown>, field: string, ctx: string): string | undefined {
  const v = obj[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${ctx}.${field} must be a string`);
  return v;
}

function readStringArray(v: unknown, ctx: string): string[] {
  if (!Array.isArray(v)) throw new Error(`${ctx} must be an array`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string') throw new Error(`${ctx} entries must be strings`);
    out.push(item);
  }
  return out;
}

function readOptStringArray(obj: Record<string, unknown>, field: string, ctx: string): string[] | undefined {
  const v = obj[field];
  if (v === undefined) return undefined;
  return readStringArray(v, `${ctx}.${field}`);
}

function parsePrincipal(item: unknown, idx: number): AuthzPrincipal {
  if (!isPlainRecord(item)) throw new Error(`principals[${idx}] must be an object`);
  const attrsRaw = item['attributes'];
  let attributes: Record<string, string | number | boolean | null> | undefined;
  if (attrsRaw !== undefined) {
    if (!isPlainRecord(attrsRaw)) throw new Error(`principals[${idx}].attributes must be an object`);
    attributes = {};
    for (const [k, val] of Object.entries(attrsRaw)) {
      if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        attributes[k] = val;
      } else {
        throw new Error(`principals[${idx}].attributes.${k} must be primitive or null`);
      }
    }
  }
  return {
    id: readString(item, 'id', `principals[${idx}]`),
    tenant: readString(item, 'tenant', `principals[${idx}]`),
    roles: readStringArray(item['roles'], `principals[${idx}].roles`),
    ...(attributes !== undefined ? { attributes } : {}),
  };
}

function parseRole(item: unknown, idx: number): AuthzRole {
  if (!isPlainRecord(item)) throw new Error(`roles[${idx}] must be an object`);
  const grants = readOptStringArray(item, 'grants', `roles[${idx}]`);
  const canGrantRoles = readOptStringArray(item, 'canGrantRoles', `roles[${idx}]`);
  const delegatesTo = readOptStringArray(item, 'delegatesTo', `roles[${idx}]`);
  return {
    name: readString(item, 'name', `roles[${idx}]`),
    capabilities: readStringArray(item['capabilities'], `roles[${idx}].capabilities`),
    ...(grants !== undefined ? { grants } : {}),
    ...(canGrantRoles !== undefined ? { canGrantRoles } : {}),
    ...(delegatesTo !== undefined ? { delegatesTo } : {}),
  };
}

function parseDelegation(item: unknown, idx: number): AuthzDelegation {
  if (!isPlainRecord(item)) throw new Error(`delegations[${idx}] must be an object`);
  return {
    fromRole: readString(item, 'fromRole', `delegations[${idx}]`),
    toRole: readString(item, 'toRole', `delegations[${idx}]`),
  };
}

function parseAbacRule(item: unknown, idx: number): AbacRule {
  if (!isPlainRecord(item)) throw new Error(`abacRules[${idx}] must be an object`);
  const effectRaw = readString(item, 'effect', `abacRules[${idx}]`);
  if (effectRaw !== 'allow' && effectRaw !== 'deny') {
    throw new Error(`abacRules[${idx}].effect must be 'allow' or 'deny'`);
  }
  const roles = readOptStringArray(item, 'roles', `abacRules[${idx}]`);
  const condition = readOptString(item, 'condition', `abacRules[${idx}]`);
  const tenantScoped = item['tenantScoped'];
  if (tenantScoped !== undefined && typeof tenantScoped !== 'boolean') {
    throw new Error(`abacRules[${idx}].tenantScoped must be a boolean`);
  }
  return {
    id: readString(item, 'id', `abacRules[${idx}]`),
    effect: effectRaw,
    ...(roles !== undefined ? { roles } : {}),
    actions: readStringArray(item['actions'], `abacRules[${idx}].actions`),
    resource: readString(item, 'resource', `abacRules[${idx}]`),
    ...(tenantScoped !== undefined ? { tenantScoped } : {}),
    ...(condition !== undefined ? { condition } : {}),
  };
}

function parsePolicySpec(item: unknown, ctx: string): RlsPolicySpec {
  if (!isPlainRecord(item)) throw new Error(`${ctx} must be an object`);
  const usingExpr = readOptString(item, 'usingExpr', ctx);
  const withCheckExpr = readOptString(item, 'withCheckExpr', ctx);
  const sourceFile = readOptString(item, 'sourceFile', ctx);
  if (typeof item['permissive'] !== 'boolean') throw new Error(`${ctx}.permissive must be a boolean`);
  return {
    name: readString(item, 'name', ctx),
    table: readString(item, 'table', ctx),
    command: toRlsCommand(readString(item, 'command', ctx)),
    permissive: item['permissive'],
    roles: readStringArray(item['roles'], `${ctx}.roles`),
    ...(usingExpr !== undefined ? { usingExpr } : {}),
    ...(withCheckExpr !== undefined ? { withCheckExpr } : {}),
    ...(sourceFile !== undefined ? { sourceFile } : {}),
  };
}

function parseTableSpec(item: unknown, idx: number): RlsTableSpec {
  if (!isPlainRecord(item)) throw new Error(`tables[${idx}] must be an object`);
  const ctx = `tables[${idx}]`;
  if (typeof item['rlsEnabled'] !== 'boolean') throw new Error(`${ctx}.rlsEnabled must be a boolean`);
  if (typeof item['rlsForced'] !== 'boolean') throw new Error(`${ctx}.rlsForced must be a boolean`);
  const nonBypass = item['nonBypassRole'];
  if (nonBypass !== undefined && typeof nonBypass !== 'boolean') {
    throw new Error(`${ctx}.nonBypassRole must be a boolean`);
  }
  const policiesRaw = item['policies'];
  if (!Array.isArray(policiesRaw)) throw new Error(`${ctx}.policies must be an array`);
  const schema = readOptString(item, 'schema', ctx);
  const tenantColumn = readOptString(item, 'tenantColumn', ctx);
  const sourceFile = readOptString(item, 'sourceFile', ctx);
  return {
    name: readString(item, 'name', ctx),
    ...(schema !== undefined ? { schema } : {}),
    columns: readStringArray(item['columns'], `${ctx}.columns`),
    rlsEnabled: item['rlsEnabled'],
    rlsForced: item['rlsForced'],
    ...(nonBypass !== undefined ? { nonBypassRole: nonBypass } : {}),
    ...(tenantColumn !== undefined ? { tenantColumn } : {}),
    policies: policiesRaw.map((p, pi) => parsePolicySpec(p, `${ctx}.policies[${pi}]`)),
    ...(sourceFile !== undefined ? { sourceFile } : {}),
  };
}

function parseFunctionSpec(item: unknown, idx: number): SecurityDefinerFunctionSpec {
  if (!isPlainRecord(item)) throw new Error(`functions[${idx}] must be an object`);
  const ctx = `functions[${idx}]`;
  if (typeof item['securityDefiner'] !== 'boolean') throw new Error(`${ctx}.securityDefiner must be a boolean`);
  if (typeof item['hasSearchPath'] !== 'boolean') throw new Error(`${ctx}.hasSearchPath must be a boolean`);
  if (typeof item['hasTenantCheck'] !== 'boolean') throw new Error(`${ctx}.hasTenantCheck must be a boolean`);
  const searchPath = readOptString(item, 'searchPath', ctx);
  const sourceFile = readOptString(item, 'sourceFile', ctx);
  return {
    name: readString(item, 'name', ctx),
    securityDefiner: item['securityDefiner'],
    hasSearchPath: item['hasSearchPath'],
    ...(searchPath !== undefined ? { searchPath } : {}),
    hasTenantCheck: item['hasTenantCheck'],
    body: readString(item, 'body', ctx),
    ...(sourceFile !== undefined ? { sourceFile } : {}),
  };
}

function parseSodRule(item: unknown, idx: number): SodRuleSpec {
  if (!isPlainRecord(item)) throw new Error(`separationOfDuties[${idx}] must be an object`);
  const ctx = `separationOfDuties[${idx}]`;
  return {
    id: readString(item, 'id', ctx),
    action: readString(item, 'action', ctx),
    initiateCapability: readString(item, 'initiateCapability', ctx),
    approveCapability: readString(item, 'approveCapability', ctx),
  };
}

function parseOptArray<T>(raw: Record<string, unknown>, field: string, fn: (item: unknown, idx: number) => T): T[] | undefined {
  const v = raw[field];
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error(`Model field '${field}' must be an array`);
  return v.map((item, idx) => fn(item, idx));
}

export function validateAuthzModel(raw: unknown): AuthzModel {
  if (!isPlainRecord(raw)) throw new Error('AuthZ model must be a JSON object');
  if (raw['schema'] !== AUTHZ_MODEL_SCHEMA) {
    throw new Error(`Invalid model schema: expected '${AUTHZ_MODEL_SCHEMA}', got '${String(raw['schema'])}'`);
  }
  const tenants = readOptStringArray(raw, 'tenants', 'model');
  const principals = parseOptArray(raw, 'principals', parsePrincipal);
  const roles = parseOptArray(raw, 'roles', parseRole);
  const delegations = parseOptArray(raw, 'delegations', parseDelegation);
  const privilegedCapabilities = readOptStringArray(raw, 'privilegedCapabilities', 'model');
  const privilegedRoles = readOptStringArray(raw, 'privilegedRoles', 'model');
  const abacRules = parseOptArray(raw, 'abacRules', parseAbacRule);
  const tables = parseOptArray(raw, 'tables', parseTableSpec);
  const functions = parseOptArray(raw, 'functions', parseFunctionSpec);
  const separationOfDuties = parseOptArray(raw, 'separationOfDuties', parseSodRule);
  return {
    schema: AUTHZ_MODEL_SCHEMA,
    ...(tenants !== undefined ? { tenants } : {}),
    ...(principals !== undefined ? { principals } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(delegations !== undefined ? { delegations } : {}),
    ...(privilegedCapabilities !== undefined ? { privilegedCapabilities } : {}),
    ...(privilegedRoles !== undefined ? { privilegedRoles } : {}),
    ...(abacRules !== undefined ? { abacRules } : {}),
    ...(tables !== undefined ? { tables } : {}),
    ...(functions !== undefined ? { functions } : {}),
    ...(separationOfDuties !== undefined ? { separationOfDuties } : {}),
  };
}

export function mergeSqlIntoModel(base: AuthzModel | undefined, sql: SqlParseResult): AuthzModel {
  const existingTables = new Map<string, RlsTableSpec>();
  for (const t of base?.tables ?? []) existingTables.set(normalizeIdent(t.name), t);

  for (const st of sql.tables) {
    const key = normalizeIdent(st.name);
    const prev = existingTables.get(key);
    if (!prev) {
      existingTables.set(key, st);
    } else {
      existingTables.set(key, {
        ...prev,
        columns: [...new Set([...prev.columns, ...st.columns])],
        rlsEnabled: prev.rlsEnabled || st.rlsEnabled,
        rlsForced: prev.rlsForced || st.rlsForced,
        policies: [...prev.policies, ...st.policies],
      });
    }
  }

  return {
    schema: AUTHZ_MODEL_SCHEMA,
    ...(base?.tenants !== undefined ? { tenants: base.tenants } : {}),
    ...(base?.principals !== undefined ? { principals: base.principals } : {}),
    ...(base?.roles !== undefined ? { roles: base.roles } : {}),
    ...(base?.delegations !== undefined ? { delegations: base.delegations } : {}),
    ...(base?.privilegedCapabilities !== undefined ? { privilegedCapabilities: base.privilegedCapabilities } : {}),
    ...(base?.privilegedRoles !== undefined ? { privilegedRoles: base.privilegedRoles } : {}),
    ...(base?.abacRules !== undefined ? { abacRules: base.abacRules } : {}),
    ...(base?.separationOfDuties !== undefined ? { separationOfDuties: base.separationOfDuties } : {}),
    tables: [...existingTables.values()],
    functions: [...(base?.functions ?? []), ...sql.functions],
  };
}

export function buildErrorReceipt(message: string): AuthzProofReceipt {
  const invariants: InvariantResult[] = ALL_INVARIANT_IDS.map((id) => ({
    id,
    status: 'ERROR',
    checkedStates: 0,
    violationCount: 0,
    summary: `Not evaluated due to error: ${message}`,
  }));
  const payload: Omit<AuthzProofReceipt, 'digest'> = {
    schema: AUTHZ_PROOF_SCHEMA,
    verdict: 'ERROR',
    invariants,
    counterexamples: [],
    stats: {
      tablesAnalyzed: 0,
      policiesAnalyzed: 0,
      functionsAnalyzed: 0,
      rolesAnalyzed: 0,
      principalsAnalyzed: 0,
      statesExplored: 0,
      invariantsPassed: 0,
      invariantsFailed: 0,
    },
    error: message,
  };
  return { ...payload, digest: computeDigest(payload) };
}

export function proveAuthzModel(model: AuthzModel, options: ProveAuthzOptions = {}): AuthzProofReceipt {
  try {
    const validated = validateAuthzModel(model);
    const tables = validated.tables ?? [];
    const functions = validated.functions ?? [];
    const roles = validated.roles ?? [];
    const principals = validated.principals ?? [];

    if (options.strict === true && tables.length === 0 && roles.length === 0 && principals.length === 0 && functions.length === 0) {
      return buildErrorReceipt('Strict mode: model contains zero tables, roles, principals, or functions to prove');
    }

    const rawTenants = validated.tenants ?? [];
    const tenantA = rawTenants[0] ?? 'tenant_a';
    const tenantB = rawTenants.find((t) => t !== tenantA) ?? (tenantA === 'tenant_b' ? 'tenant_a' : 'tenant_b');
    const tenantPair: readonly [string, string] = [tenantA, tenantB];

    const c1 = checkCrossTenantIsolation(validated, tenantPair);
    const c2 = checkNoPrivilegeEscalation(validated);
    const c3 = checkRlsMandatoryOnSensitiveTables(validated);
    const c4 = checkFailClosedMissingContext(validated, tenantPair);
    const c5 = checkSeparationOfDuties(validated);

    const invariants: readonly InvariantResult[] = [c1.result, c2.result, c3.result, c4.result, c5.result];
    const counterexamples: readonly CounterexampleWitness[] = [
      ...c1.witnesses,
      ...c2.witnesses,
      ...c3.witnesses,
      ...c4.witnesses,
      ...c5.witnesses,
    ];

    const invariantsPassed = invariants.filter((inv) => inv.status === 'PROVED').length;
    const invariantsFailed = invariants.length - invariantsPassed;
    const statesExplored = invariants.reduce((acc, inv) => acc + inv.checkedStates, 0);
    const policiesAnalyzed = tables.reduce((acc, t) => acc + t.policies.length, 0);
    const verdict: AuthzVerdict = invariantsFailed === 0 ? 'PROVED' : 'REFUTED';

    const payload: Omit<AuthzProofReceipt, 'digest'> = {
      schema: AUTHZ_PROOF_SCHEMA,
      verdict,
      invariants,
      counterexamples,
      stats: {
        tablesAnalyzed: tables.length,
        policiesAnalyzed,
        functionsAnalyzed: functions.length,
        rolesAnalyzed: roles.length,
        principalsAnalyzed: principals.length,
        statesExplored,
        invariantsPassed,
        invariantsFailed,
      },
    };
    return { ...payload, digest: computeDigest(payload) };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return buildErrorReceipt(msg);
  }
}

export function provePostgresSql(sql: string, sourceFile = '<inline>', options: ProveAuthzOptions = {}): AuthzProofReceipt {
  try {
    const parsed = parsePostgresSql(sql, sourceFile);
    const model = mergeSqlIntoModel(undefined, parsed);
    return proveAuthzModel(model, options);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return buildErrorReceipt(msg);
  }
}

export function proveFromInputs(
  inputs: { readonly modelPath?: string; readonly sqlDir?: string },
  options: ProveAuthzOptions = {},
): AuthzProofReceipt {
  try {
    if (inputs.modelPath === undefined && inputs.sqlDir === undefined) {
      return buildErrorReceipt('At least one of --model or --sql-dir is required');
    }
    let baseModel: AuthzModel | undefined;
    if (inputs.modelPath !== undefined) {
      if (!existsSync(inputs.modelPath)) return buildErrorReceipt(`Model file does not exist: ${inputs.modelPath}`);
      const rawText = readFileSync(inputs.modelPath, 'utf8');
      const parsedJson: unknown = JSON.parse(rawText);
      baseModel = validateAuthzModel(parsedJson);
    }
    let finalModel: AuthzModel;
    if (inputs.sqlDir !== undefined) {
      const sqlParsed = parseSqlDirectory(inputs.sqlDir);
      finalModel = mergeSqlIntoModel(baseModel, sqlParsed);
    } else if (baseModel !== undefined) {
      finalModel = baseModel;
    } else {
      return buildErrorReceipt('No model or SQL inputs loaded');
    }
    return proveAuthzModel(finalModel, options);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return buildErrorReceipt(msg);
  }
}
