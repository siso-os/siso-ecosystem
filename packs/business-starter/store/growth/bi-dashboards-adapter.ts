// Reference OSS Adapter: `bi-dashboards` (Metabase AGPL-3.0 read-only replica container) with twin -> live switch.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets, isRecord, parseJson, redact } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export type BiDashboardsCapability = 'reports.read' | 'reports.write';
export type BiDashboardsErrorCode =
  | 'DENIED'
  | 'NOT_FOUND'
  | 'BAD_INPUT'
  | 'READ_ONLY_VIOLATION'
  | 'MONEY_CONTRACT_VIOLATION'
  | 'SECRET_REJECTED'
  | 'MISCONFIGURED'
  | 'UPSTREAM';

export type BiColumnKind = 'text' | 'integer' | 'boolean' | 'timestamp' | 'money';
export type BiDisplayType = 'table' | 'bar' | 'line' | 'pie' | 'scalar';
export type BiFilterOp = '=' | '!=' | '<' | '<=' | '>' | '>=';
export type BiSortDirection = 'asc' | 'desc';

export interface BiMinorMoney {
  readonly amountMinor: string;
  readonly currency: string;
}

export interface BiMoneyTotal {
  readonly amountMinor: string;
  readonly currency: string;
  readonly wire: 'int-string+iso4217';
  readonly ledgerSync: 'read-only';
}

export interface BiMoneyContract {
  readonly touchesMoney: true;
  readonly unit: 'integer-minor';
  readonly wire: 'int-string+iso4217';
  readonly floatsAllowed: false;
  readonly ledgerSync: 'read-only';
}

export interface BiQueryColumn {
  readonly name: string;
  readonly kind: BiColumnKind;
  readonly currency?: string;
}

export type BiCellValue = string | number | boolean | null | BiMinorMoney;
export type BiQueryRow = Readonly<Record<string, BiCellValue>>;

export interface BiStructuredFilter {
  readonly column: string;
  readonly op: BiFilterOp;
  readonly value: string | number | boolean;
}

export interface BiStructuredOrder {
  readonly column: string;
  readonly direction: BiSortDirection;
}

export interface BiSqlQuery {
  readonly kind: 'sql';
  readonly sql: string;
}

export interface BiStructuredQuery {
  readonly kind: 'structured';
  readonly table: string;
  readonly columns: readonly string[];
  readonly filters?: readonly BiStructuredFilter[];
  readonly groupBy?: readonly string[];
  readonly orderBy?: readonly BiStructuredOrder[];
  readonly limit?: number;
}

export type BiQuestionQuery = BiSqlQuery | BiStructuredQuery;

export interface BiCompiledQuery {
  readonly sql: string;
  readonly params: readonly (string | number | boolean)[];
}

export interface BiQuestion {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly display: BiDisplayType;
  readonly databaseId: number;
  readonly query: BiQuestionQuery;
  readonly compiledSql: string;
  readonly columns: readonly BiQueryColumn[];
  readonly ledgerSync: 'read-only';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BiCreateQuestionInput {
  readonly name: string;
  readonly description?: string;
  readonly display?: BiDisplayType;
  readonly databaseId?: number;
  readonly query: BiQuestionQuery;
  readonly columns?: readonly BiQueryColumn[];
}

export interface BiUpdateQuestionInput {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly display?: BiDisplayType;
  readonly query?: BiQuestionQuery;
  readonly columns?: readonly BiQueryColumn[];
}

export interface BiQuestionResult {
  readonly questionId: string;
  readonly compiledSql: string;
  readonly columns: readonly BiQueryColumn[];
  readonly rows: readonly BiQueryRow[];
  readonly rowCount: number;
  readonly moneyTotals: Readonly<Record<string, readonly BiMoneyTotal[]>>;
  readonly ledgerSync: 'read-only';
  readonly executedAt: string;
}

export interface BiDashboardCard {
  readonly id: string;
  readonly questionId: string;
  readonly row: number;
  readonly col: number;
  readonly sizeX: number;
  readonly sizeY: number;
}

export interface BiDashboard {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly cards: readonly BiDashboardCard[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BiCreateDashboardInput {
  readonly name: string;
  readonly description?: string;
}

export interface BiUpdateDashboardInput {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface BiAddCardInput {
  readonly dashboardId: string;
  readonly questionId: string;
  readonly row?: number;
  readonly col?: number;
  readonly sizeX?: number;
  readonly sizeY?: number;
}

export interface BiReplicaTable {
  readonly name: string;
  readonly columns: readonly BiQueryColumn[];
  readonly rows: readonly BiQueryRow[];
}

export interface BiDashboardsTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'bi-dashboards';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly moneyContract: BiMoneyContract;
  readonly tables: readonly BiReplicaTable[];
  readonly questions: readonly BiQuestion[];
  readonly dashboards: readonly BiDashboard[];
}

export interface BiDashboardsAdapterConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
}

export interface BiDashboardsPort {
  listQuestions(actor: ActorContext): Promise<readonly BiQuestion[]>;
  createQuestion(actor: ActorContext, input: BiCreateQuestionInput): Promise<BiQuestion>;
  updateQuestion(actor: ActorContext, input: BiUpdateQuestionInput): Promise<BiQuestion>;
  runQuestion(actor: ActorContext, questionId: string): Promise<BiQuestionResult>;
  listDashboards(actor: ActorContext): Promise<readonly BiDashboard[]>;
  createDashboard(actor: ActorContext, input: BiCreateDashboardInput): Promise<BiDashboard>;
  updateDashboard(actor: ActorContext, input: BiUpdateDashboardInput): Promise<BiDashboard>;
  addCardToDashboard(actor: ActorContext, input: BiAddCardInput): Promise<BiDashboard>;
}

export class BiDashboardsAdapterError extends Error {
  readonly code: BiDashboardsErrorCode;
  constructor(code: BiDashboardsErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'BiDashboardsAdapterError';
    this.code = code;
  }
}

export const DEFAULT_BI_DASHBOARDS_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'bi-dashboards', 'fixture.json',
);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_DATABASE_ID = 1;
const DEFAULT_TWIN_NOW = '2026-12-25T10:00:00Z';
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const INT_STR_RE = /^-?[0-9]+$/;
const ISO4217_RE = /^[A-Z]{3}$/;
const DOLLAR_QUOTE_RE = /^\$[A-Za-z_]*\$/;
const WORD_RE = /[A-Za-z_][A-Za-z0-9_]*/g;
const FROM_RE = /\bFROM\s+([A-Za-z_][A-Za-z0-9_]*)/i;
const LIMIT_RE = /\bLIMIT\s+(\d+)/i;

const FORBIDDEN_SQL_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'CREATE',
  'COPY',
  'INTO',
]);

const COLUMN_KINDS = new Set<string>(['text', 'integer', 'boolean', 'timestamp', 'money']);
const DISPLAY_TYPES = new Set<string>(['table', 'bar', 'line', 'pie', 'scalar']);
const FILTER_OPS = new Set<string>(['=', '!=', '<', '<=', '>', '>=']);
const SORT_DIRS = new Set<string>(['asc', 'desc']);

function requireCap(actor: ActorContext, cap: BiDashboardsCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new BiDashboardsAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function assertNoSecrets(text: string, label: string): void {
  const hits = findSecrets(text);
  const first = hits[0];
  if (first !== undefined) {
    throw new BiDashboardsAdapterError(
      'SECRET_REJECTED',
      `${label} contains ${first.what} (${redact(first.match)}).`,
    );
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  const clean = value.trim();
  assertNoSecrets(clean, label);
  return clean;
}

function optionalText(value: unknown, label: string): string {
  if (value === undefined) return '';
  if (typeof value !== 'string') {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be a string.`);
  }
  const clean = value.trim();
  assertNoSecrets(clean, label);
  return clean;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must match [A-Za-z0-9._:-]{1,128}.`);
  }
  return value;
}

function requireIdent(value: unknown, label: string): string {
  if (typeof value !== 'string' || !IDENT_RE.test(value)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be a valid SQL identifier.`);
  }
  return value;
}

function requireSafeInt(value: unknown, label: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be an integer >= ${min}.`);
  }
  return value;
}

function stripSqlCommentsAndLiterals(rawSql: string): string {
  let out = '';
  let i = 0;
  while (i < rawSql.length) {
    const ch = rawSql[i];
    const next = rawSql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < rawSql.length && rawSql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < rawSql.length) {
        if (rawSql[i] === '*' && rawSql[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new BiDashboardsAdapterError('READ_ONLY_VIOLATION', 'unclosed SQL block comment.');
      }
      out += ' ';
      continue;
    }
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < rawSql.length) {
        if (rawSql[i] === "'") {
          if (rawSql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new BiDashboardsAdapterError('BAD_INPUT', 'unclosed SQL string literal.');
      }
      out += "''";
      continue;
    }
    if (ch === '$' && DOLLAR_QUOTE_RE.test(rawSql.slice(i))) {
      throw new BiDashboardsAdapterError('READ_ONLY_VIOLATION', 'dollar-quoted SQL strings are forbidden.');
    }
    out += ch;
    i++;
  }
  return out;
}

/** Validates SQL is a single secret-free SELECT/WITH statement safe for a read-only replica. */
export function validateReadOnlySql(rawSql: unknown): string {
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'sql must be a non-empty string.');
  }
  assertNoSecrets(rawSql, 'sql');
  const stripped = stripSqlCommentsAndLiterals(rawSql).trim();
  const body = stripped.endsWith(';') ? stripped.slice(0, -1).trim() : stripped;
  if (body.length === 0) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'sql must contain a SELECT or WITH statement.');
  }
  if (body.includes(';')) {
    throw new BiDashboardsAdapterError('READ_ONLY_VIOLATION', 'stacked SQL queries are forbidden.');
  }
  const tokens = [...body.matchAll(WORD_RE)].map((m) => m[0].toUpperCase());
  const head = tokens[0];
  if (head !== 'SELECT' && head !== 'WITH') {
    throw new BiDashboardsAdapterError('READ_ONLY_VIOLATION', 'only SELECT or WITH queries are allowed.');
  }
  for (const tok of tokens) {
    if (FORBIDDEN_SQL_KEYWORDS.has(tok)) {
      throw new BiDashboardsAdapterError(
        'READ_ONLY_VIOLATION',
        `mutating SQL keyword "${tok}" is forbidden on read-only replica.`,
      );
    }
  }
  return rawSql.trim();
}

/** Validates integer minor-unit money (`int-string+iso4217`) and rejects floats and raw numbers. */
export function parseBiMinorMoney(value: unknown, expectedCurrency?: string): BiMinorMoney {
  if (!isRecord(value)) {
    throw new BiDashboardsAdapterError(
      'MONEY_CONTRACT_VIOLATION',
      'money column value must be an { amountMinor, currency } object (no floats).',
    );
  }
  const amountMinor = value['amountMinor'];
  const currency = value['currency'];
  if (typeof amountMinor !== 'string' || !INT_STR_RE.test(amountMinor)) {
    throw new BiDashboardsAdapterError(
      'MONEY_CONTRACT_VIOLATION',
      'amountMinor must be an integer string with no decimal point.',
    );
  }
  if (typeof currency !== 'string' || !ISO4217_RE.test(currency)) {
    throw new BiDashboardsAdapterError(
      'MONEY_CONTRACT_VIOLATION',
      'currency must be a 3-letter uppercase ISO-4217 code.',
    );
  }
  if (expectedCurrency !== undefined && currency !== expectedCurrency) {
    throw new BiDashboardsAdapterError(
      'MONEY_CONTRACT_VIOLATION',
      `currency mismatch: expected ${expectedCurrency}, got ${currency}.`,
    );
  }
  return { amountMinor, currency };
}

/** Sums money cells per ISO-4217 currency in exact BigInt minor units. */
export function sumBiMoneyByCurrency(
  rows: readonly BiQueryRow[],
  column: BiQueryColumn,
): readonly BiMoneyTotal[] {
  if (column.kind !== 'money') {
    throw new BiDashboardsAdapterError('BAD_INPUT', `column "${column.name}" is not a money column.`);
  }
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    const cell = row[column.name];
    if (cell === null || cell === undefined) continue;
    const money = parseBiMinorMoney(cell, column.currency);
    totals.set(money.currency, (totals.get(money.currency) ?? 0n) + BigInt(money.amountMinor));
  }
  return [...totals.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([currency, sum]) => ({
      amountMinor: sum.toString(),
      currency,
      wire: 'int-string+iso4217',
      ledgerSync: 'read-only',
    }));
}

function validateCellValue(value: unknown, col: BiQueryColumn, label: string): BiCellValue {
  if (value === null) return null;
  switch (col.kind) {
    case 'money':
      return parseBiMinorMoney(value, col.currency);
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be a safe integer or null.`);
      }
      return value;
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be a boolean or null.`);
      }
      return value;
    case 'text':
    case 'timestamp':
      if (typeof value !== 'string') {
        throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be a string or null.`);
      }
      assertNoSecrets(value, label);
      return value;
    default:
      throw new BiDashboardsAdapterError('BAD_INPUT', `${label} has unsupported column kind.`);
  }
}

function validateRowsAndSum(
  columns: readonly BiQueryColumn[],
  rawRows: readonly unknown[],
  label: string,
): {
  readonly rows: readonly BiQueryRow[];
  readonly moneyTotals: Readonly<Record<string, readonly BiMoneyTotal[]>>;
} {
  const rows: BiQueryRow[] = rawRows.map((entry, idx) => {
    if (!isRecord(entry)) {
      throw new BiDashboardsAdapterError('UPSTREAM', `${label}[${idx}] must be an object.`);
    }
    const row: Record<string, BiCellValue> = {};
    for (const col of columns) {
      const rawCell = entry[col.name];
      row[col.name] = rawCell === undefined ? null : validateCellValue(rawCell, col, `${label}[${idx}].${col.name}`);
    }
    return row;
  });
  const moneyTotals: Record<string, readonly BiMoneyTotal[]> = {};
  for (const col of columns) {
    if (col.kind === 'money') {
      moneyTotals[col.name] = sumBiMoneyByCurrency(rows, col);
    }
  }
  return { rows, moneyTotals };
}

/** Compiles a structured BI question into parameterized read-only SQL ($1, $2 placeholders). */
export function buildStructuredQuestionSql(query: BiStructuredQuery): BiCompiledQuery {
  const table = requireIdent(query.table, 'query.table');
  if (query.columns.length === 0) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'query.columns must contain at least one column.');
  }
  const cols = query.columns.map((c, i) => requireIdent(c, `query.columns[${i}]`));
  const params: (string | number | boolean)[] = [];
  const clauses: string[] = ['SELECT', cols.join(', '), 'FROM', table];

  const filters = query.filters ?? [];
  if (filters.length > 0) {
    const parts = filters.map((f, i) => {
      const col = requireIdent(f.column, `query.filters[${i}].column`);
      if (!FILTER_OPS.has(f.op)) {
        throw new BiDashboardsAdapterError('BAD_INPUT', `unsupported filter operator "${f.op}".`);
      }
      if (typeof f.value === 'string') {
        assertNoSecrets(f.value, `query.filters[${i}].value`);
      } else if (typeof f.value === 'number' && !Number.isSafeInteger(f.value)) {
        throw new BiDashboardsAdapterError('BAD_INPUT', `query.filters[${i}].value must be a safe integer.`);
      }
      params.push(f.value);
      return `${col} ${f.op} $${params.length}`;
    });
    clauses.push('WHERE', parts.join(' AND '));
  }

  const groupBy = query.groupBy ?? [];
  if (groupBy.length > 0) {
    clauses.push('GROUP BY', groupBy.map((g, i) => requireIdent(g, `query.groupBy[${i}]`)).join(', '));
  }

  const orderBy = query.orderBy ?? [];
  if (orderBy.length > 0) {
    const parts = orderBy.map((o, i) => {
      const col = requireIdent(o.column, `query.orderBy[${i}].column`);
      if (!SORT_DIRS.has(o.direction)) {
        throw new BiDashboardsAdapterError('BAD_INPUT', `invalid sort direction "${o.direction}".`);
      }
      return `${col} ${o.direction.toUpperCase()}`;
    });
    clauses.push('ORDER BY', parts.join(', '));
  }

  if (query.limit !== undefined) {
    const limit = requireSafeInt(query.limit, 'query.limit', 1);
    clauses.push('LIMIT', String(limit));
  }

  const sql = validateReadOnlySql(clauses.join(' '));
  return { sql, params };
}

function compileQuestionQuery(query: BiQuestionQuery): string {
  return query.kind === 'sql' ? validateReadOnlySql(query.sql) : buildStructuredQuestionSql(query).sql;
}

function decodeColumn(v: unknown, label: string): BiQueryColumn {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be an object.`);
  const kind = v['kind'];
  if (typeof kind !== 'string' || !COLUMN_KINDS.has(kind)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.kind is invalid.`);
  }
  const name = requireIdent(v['name'], `${label}.name`);
  const currencyRaw = v['currency'];
  if (currencyRaw !== undefined) {
    if (kind !== 'money') {
      throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.currency is only allowed on money columns.`);
    }
    if (typeof currencyRaw !== 'string' || !ISO4217_RE.test(currencyRaw)) {
      throw new BiDashboardsAdapterError('MONEY_CONTRACT_VIOLATION', `${label}.currency must be ISO-4217.`);
    }
    return { name, kind, currency: currencyRaw };
  }
  return { name, kind: kind as BiColumnKind };
}

function decodeFilter(v: unknown, label: string): BiStructuredFilter {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be an object.`);
  const op = v['op'];
  if (typeof op !== 'string' || !FILTER_OPS.has(op)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.op is invalid.`);
  }
  const value = v['value'];
  if (typeof value === 'string') {
    assertNoSecrets(value, `${label}.value`);
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.value must be a safe integer.`);
    }
  } else if (typeof value !== 'boolean') {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.value must be string, integer, or boolean.`);
  }
  return { column: requireIdent(v['column'], `${label}.column`), op: op as BiFilterOp, value };
}

function decodeOrder(v: unknown, label: string): BiStructuredOrder {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be an object.`);
  const dir = v['direction'];
  if (typeof dir !== 'string' || !SORT_DIRS.has(dir)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.direction must be asc or desc.`);
  }
  return { column: requireIdent(v['column'], `${label}.column`), direction: dir as BiSortDirection };
}

function decodeQuery(v: unknown, label: string): BiQuestionQuery {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be an object.`);
  if (v['kind'] === 'sql') {
    return { kind: 'sql', sql: validateReadOnlySql(v['sql']) };
  }
  if (v['kind'] !== 'structured') {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.kind must be "sql" or "structured".`);
  }
  if (!Array.isArray(v['columns']) || v['columns'].length === 0) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label}.columns must be a non-empty array.`);
  }
  const rawFilters = v['filters'];
  const rawGroupBy = v['groupBy'];
  const rawOrderBy = v['orderBy'];
  const query: BiStructuredQuery = {
    kind: 'structured',
    table: requireIdent(v['table'], `${label}.table`),
    columns: v['columns'].map((c, i) => requireIdent(c, `${label}.columns[${i}]`)),
    ...(Array.isArray(rawFilters) ? { filters: rawFilters.map((f, i) => decodeFilter(f, `${label}.filters[${i}]`)) } : {}),
    ...(Array.isArray(rawGroupBy)
      ? { groupBy: rawGroupBy.map((g, i) => requireIdent(g, `${label}.groupBy[${i}]`)) }
      : {}),
    ...(Array.isArray(rawOrderBy) ? { orderBy: rawOrderBy.map((o, i) => decodeOrder(o, `${label}.orderBy[${i}]`)) } : {}),
    ...(v['limit'] !== undefined ? { limit: requireSafeInt(v['limit'], `${label}.limit`, 1) } : {}),
  };
  buildStructuredQuestionSql(query);
  return query;
}

function decodeDisplay(v: unknown, label: string): BiDisplayType {
  if (typeof v !== 'string' || !DISPLAY_TYPES.has(v)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be one of table, bar, line, pie, scalar.`);
  }
  return v as BiDisplayType;
}

function decodeQuestion(v: unknown, label: string): BiQuestion {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('UPSTREAM', `${label} must be an object.`);
  if (v['ledgerSync'] !== 'read-only') {
    throw new BiDashboardsAdapterError('MONEY_CONTRACT_VIOLATION', `${label}.ledgerSync must be "read-only".`);
  }
  if (!Array.isArray(v['columns'])) {
    throw new BiDashboardsAdapterError('UPSTREAM', `${label}.columns must be an array.`);
  }
  const query = decodeQuery(v['query'], `${label}.query`);
  const compiledSql = validateReadOnlySql(v['compiledSql']);
  return {
    id: requireId(v['id'], `${label}.id`),
    name: requireText(v['name'], `${label}.name`),
    description: optionalText(v['description'], `${label}.description`),
    display: decodeDisplay(v['display'], `${label}.display`),
    databaseId: requireSafeInt(v['databaseId'], `${label}.databaseId`, 1),
    query,
    compiledSql,
    columns: v['columns'].map((c, i) => decodeColumn(c, `${label}.columns[${i}]`)),
    ledgerSync: 'read-only',
    createdAt: requireText(v['createdAt'], `${label}.createdAt`),
    updatedAt: requireText(v['updatedAt'], `${label}.updatedAt`),
  };
}

function decodeQuestionResult(v: unknown, label: string): BiQuestionResult {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('UPSTREAM', `${label} must be an object.`);
  if (v['ledgerSync'] !== 'read-only') {
    throw new BiDashboardsAdapterError('MONEY_CONTRACT_VIOLATION', `${label}.ledgerSync must be "read-only".`);
  }
  if (!Array.isArray(v['columns']) || !Array.isArray(v['rows'])) {
    throw new BiDashboardsAdapterError('UPSTREAM', `${label} requires columns and rows arrays.`);
  }
  const columns = v['columns'].map((c, i) => decodeColumn(c, `${label}.columns[${i}]`));
  const { rows, moneyTotals } = validateRowsAndSum(columns, v['rows'], `${label}.rows`);
  return {
    questionId: requireId(v['questionId'], `${label}.questionId`),
    compiledSql: validateReadOnlySql(v['compiledSql']),
    columns,
    rows,
    rowCount: rows.length,
    moneyTotals,
    ledgerSync: 'read-only',
    executedAt: requireText(v['executedAt'], `${label}.executedAt`),
  };
}

function decodeDashboardCard(v: unknown, label: string): BiDashboardCard {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('UPSTREAM', `${label} must be an object.`);
  return {
    id: requireId(v['id'], `${label}.id`),
    questionId: requireId(v['questionId'], `${label}.questionId`),
    row: requireSafeInt(v['row'], `${label}.row`, 0),
    col: requireSafeInt(v['col'], `${label}.col`, 0),
    sizeX: requireSafeInt(v['sizeX'], `${label}.sizeX`, 1),
    sizeY: requireSafeInt(v['sizeY'], `${label}.sizeY`, 1),
  };
}

function decodeDashboard(v: unknown, label: string): BiDashboard {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('UPSTREAM', `${label} must be an object.`);
  if (!Array.isArray(v['cards'])) {
    throw new BiDashboardsAdapterError('UPSTREAM', `${label}.cards must be an array.`);
  }
  return {
    id: requireId(v['id'], `${label}.id`),
    name: requireText(v['name'], `${label}.name`),
    description: optionalText(v['description'], `${label}.description`),
    cards: v['cards'].map((c, i) => decodeDashboardCard(c, `${label}.cards[${i}]`)),
    createdAt: requireText(v['createdAt'], `${label}.createdAt`),
    updatedAt: requireText(v['updatedAt'], `${label}.updatedAt`),
  };
}

function decodeReplicaTable(v: unknown, label: string): BiReplicaTable {
  if (!isRecord(v)) throw new BiDashboardsAdapterError('BAD_INPUT', `${label} must be an object.`);
  if (!Array.isArray(v['columns']) || !Array.isArray(v['rows'])) {
    throw new BiDashboardsAdapterError('BAD_INPUT', `${label} requires columns and rows arrays.`);
  }
  const columns = v['columns'].map((c, i) => decodeColumn(c, `${label}.columns[${i}]`));
  const { rows } = validateRowsAndSum(columns, v['rows'], `${label}.rows`);
  return {
    name: requireIdent(v['name'], `${label}.name`),
    columns,
    rows,
  };
}

function decodeMoneyContract(v: unknown): BiMoneyContract {
  if (!isRecord(v)) {
    throw new BiDashboardsAdapterError('MONEY_CONTRACT_VIOLATION', 'fixture.moneyContract must be an object.');
  }
  if (
    v['touchesMoney'] !== true
    || v['unit'] !== 'integer-minor'
    || v['wire'] !== 'int-string+iso4217'
    || v['floatsAllowed'] !== false
    || v['ledgerSync'] !== 'read-only'
  ) {
    throw new BiDashboardsAdapterError(
      'MONEY_CONTRACT_VIOLATION',
      'fixture.moneyContract must declare integer-minor, int-string+iso4217, floatsAllowed=false, read-only.',
    );
  }
  return {
    touchesMoney: true,
    unit: 'integer-minor',
    wire: 'int-string+iso4217',
    floatsAllowed: false,
    ledgerSync: 'read-only',
  };
}

/** Loads and strictly validates a synthetic-only BI dashboards twin fixture from disk. */
export function loadBiDashboardsTwinFixture(
  fixturePath = DEFAULT_BI_DASHBOARDS_FIXTURE_PATH,
): BiDashboardsTwinFixture {
  const raw = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(raw)) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'bi-dashboards fixture must be a JSON object.');
  }
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'bi-dashboards') {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'unexpected bi-dashboards fixture schema or block id.');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'bi-dashboards fixture must declare syntheticOnly=true.');
  }
  if (!Array.isArray(raw['tables']) || !Array.isArray(raw['questions']) || !Array.isArray(raw['dashboards'])) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'fixture requires tables, questions, and dashboards arrays.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'bi-dashboards',
    version: requireText(raw['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: requireText(raw['upstream'], 'fixture.upstream'),
    moneyContract: decodeMoneyContract(raw['moneyContract']),
    tables: raw['tables'].map((t, i) => decodeReplicaTable(t, `tables[${i}]`)),
    questions: raw['questions'].map((q, i) => decodeQuestion(q, `questions[${i}]`)),
    dashboards: raw['dashboards'].map((d, i) => decodeDashboard(d, `dashboards[${i}]`)),
  };
}

function compareScalar(a: BiCellValue, b: BiCellValue): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'object' && typeof b === 'object') {
    const curCmp = a.currency.localeCompare(b.currency);
    if (curCmp !== 0) return curCmp;
    const diff = BigInt(a.amountMinor) - BigInt(b.amountMinor);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
  return 0;
}

function matchesFilter(row: BiQueryRow, filter: BiStructuredFilter): boolean {
  const actual = row[filter.column] ?? null;
  if (actual === null) return false;
  const cmp = compareScalar(actual, filter.value);
  switch (filter.op) {
    case '=':
      return cmp === 0;
    case '!=':
      return cmp !== 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    default:
      throw new BiDashboardsAdapterError('BAD_INPUT', 'unsupported filter operator.');
  }
}

function resolveTwinQuery(
  question: BiQuestion,
  tables: ReadonlyMap<string, BiReplicaTable>,
): {
  readonly columns: readonly BiQueryColumn[];
  readonly rows: readonly BiQueryRow[];
  readonly moneyTotals: Readonly<Record<string, readonly BiMoneyTotal[]>>;
} {
  if (question.query.kind === 'structured') {
    const table = tables.get(question.query.table);
    if (table === undefined) {
      throw new BiDashboardsAdapterError('NOT_FOUND', `replica table "${question.query.table}" not found.`);
    }
    const tableCols = new Map(table.columns.map((c) => [c.name, c]));
    const selectedCols: BiQueryColumn[] = question.query.columns.map((name) => {
      const col = tableCols.get(name);
      if (col === undefined) {
        throw new BiDashboardsAdapterError('BAD_INPUT', `column "${name}" not found on table "${table.name}".`);
      }
      return col;
    });
    let rows = [...table.rows];
    for (const filter of question.query.filters ?? []) {
      if (!tableCols.has(filter.column)) {
        throw new BiDashboardsAdapterError('BAD_INPUT', `filter column "${filter.column}" not found.`);
      }
      rows = rows.filter((r) => matchesFilter(r, filter));
    }
    const orderBy = question.query.orderBy ?? [];
    if (orderBy.length > 0) {
      for (const ord of orderBy) {
        if (!tableCols.has(ord.column)) {
          throw new BiDashboardsAdapterError('BAD_INPUT', `orderBy column "${ord.column}" not found.`);
        }
      }
      rows = rows.toSorted((a, b) => {
        for (const ord of orderBy) {
          const cmp = compareScalar(a[ord.column] ?? null, b[ord.column] ?? null);
          if (cmp !== 0) return ord.direction === 'asc' ? cmp : -cmp;
        }
        return 0;
      });
    }
    if (question.query.limit !== undefined) {
      rows = rows.slice(0, question.query.limit);
    }
    const projected = rows.map((r) => {
      const out: Record<string, BiCellValue> = {};
      for (const col of selectedCols) out[col.name] = r[col.name] ?? null;
      return out;
    });
    const validated = validateRowsAndSum(selectedCols, projected, `question.${question.id}`);
    return { columns: selectedCols, rows: validated.rows, moneyTotals: validated.moneyTotals };
  }

  const stripped = stripSqlCommentsAndLiterals(validateReadOnlySql(question.query.sql));
  const fromMatch = FROM_RE.exec(stripped);
  const tableName = fromMatch?.[1];
  if (tableName === undefined) {
    throw new BiDashboardsAdapterError('BAD_INPUT', 'twin SQL execution requires a FROM <table> clause.');
  }
  const table = tables.get(tableName);
  if (table === undefined) {
    throw new BiDashboardsAdapterError('NOT_FOUND', `replica table "${tableName}" not found.`);
  }
  const columns = question.columns.length > 0 ? question.columns : table.columns;
  const limitMatch = LIMIT_RE.exec(stripped);
  const rawLimit = limitMatch?.[1];
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  const sourceRows = limit === undefined ? table.rows : table.rows.slice(0, limit);
  const validated = validateRowsAndSum(columns, sourceRows, `question.${question.id}`);
  return { columns, rows: validated.rows, moneyTotals: validated.moneyTotals };
}

/** Deterministic offline Metabase twin backed by synthetic replica tables (zero network). */
export function createBiDashboardsTwin(
  opts: Pick<BiDashboardsAdapterConfig, 'fixturePath' | 'now'> = {},
): BiDashboardsPort {
  const fixture = loadBiDashboardsTwinFixture(opts.fixturePath);
  const now = opts.now ?? ((): string => DEFAULT_TWIN_NOW);
  const tables = new Map<string, BiReplicaTable>(fixture.tables.map((t) => [t.name, t]));
  const questions = new Map<string, BiQuestion>(fixture.questions.map((q) => [q.id, q]));
  const dashboards = new Map<string, BiDashboard>(fixture.dashboards.map((d) => [d.id, d]));
  let nextQuestionSeq = questions.size + 1;
  let nextDashboardSeq = dashboards.size + 1;
  let nextCardSeq = fixture.dashboards.reduce((acc, d) => acc + d.cards.length, 0) + 1;

  return {
    async listQuestions(actor) {
      requireCap(actor, 'reports.read');
      return [...questions.values()].toSorted((a, b) => a.id.localeCompare(b.id));
    },

    async createQuestion(actor, input) {
      requireCap(actor, 'reports.write');
      const name = requireText(input.name, 'name');
      const description = optionalText(input.description, 'description');
      const display = decodeDisplay(input.display ?? 'table', 'display');
      const databaseId = requireSafeInt(input.databaseId ?? DEFAULT_DATABASE_ID, 'databaseId', 1);
      const query = decodeQuery(input.query, 'query');
      const compiledSql = compileQuestionQuery(query);
      const columns = input.columns === undefined
        ? []
        : input.columns.map((c, i) => decodeColumn(c, `columns[${i}]`));
      const ts = now();
      const question: BiQuestion = {
        id: `q-${nextQuestionSeq++}`,
        name,
        description,
        display,
        databaseId,
        query,
        compiledSql,
        columns,
        ledgerSync: 'read-only',
        createdAt: ts,
        updatedAt: ts,
      };
      questions.set(question.id, question);
      return question;
    },

    async updateQuestion(actor, input) {
      requireCap(actor, 'reports.write');
      const id = requireId(input.id, 'id');
      const existing = questions.get(id);
      if (existing === undefined) {
        throw new BiDashboardsAdapterError('NOT_FOUND', `question "${id}" does not exist.`);
      }
      const query = input.query === undefined ? existing.query : decodeQuery(input.query, 'query');
      const next: BiQuestion = {
        ...existing,
        name: input.name === undefined ? existing.name : requireText(input.name, 'name'),
        description: input.description === undefined ? existing.description : optionalText(input.description, 'description'),
        display: input.display === undefined ? existing.display : decodeDisplay(input.display, 'display'),
        query,
        compiledSql: compileQuestionQuery(query),
        columns: input.columns === undefined
          ? existing.columns
          : input.columns.map((c, i) => decodeColumn(c, `columns[${i}]`)),
        updatedAt: now(),
      };
      questions.set(id, next);
      return next;
    },

    async runQuestion(actor, questionId) {
      requireCap(actor, 'reports.read');
      const id = requireId(questionId, 'questionId');
      const question = questions.get(id);
      if (question === undefined) {
        throw new BiDashboardsAdapterError('NOT_FOUND', `question "${id}" does not exist.`);
      }
      const resolved = resolveTwinQuery(question, tables);
      return {
        questionId: question.id,
        compiledSql: question.compiledSql,
        columns: resolved.columns,
        rows: resolved.rows,
        rowCount: resolved.rows.length,
        moneyTotals: resolved.moneyTotals,
        ledgerSync: 'read-only',
        executedAt: now(),
      };
    },

    async listDashboards(actor) {
      requireCap(actor, 'reports.read');
      return [...dashboards.values()].toSorted((a, b) => a.id.localeCompare(b.id));
    },

    async createDashboard(actor, input) {
      requireCap(actor, 'reports.write');
      const name = requireText(input.name, 'name');
      const description = optionalText(input.description, 'description');
      const ts = now();
      const dashboard: BiDashboard = {
        id: `dash-${nextDashboardSeq++}`,
        name,
        description,
        cards: [],
        createdAt: ts,
        updatedAt: ts,
      };
      dashboards.set(dashboard.id, dashboard);
      return dashboard;
    },

    async updateDashboard(actor, input) {
      requireCap(actor, 'reports.write');
      const id = requireId(input.id, 'id');
      const existing = dashboards.get(id);
      if (existing === undefined) {
        throw new BiDashboardsAdapterError('NOT_FOUND', `dashboard "${id}" does not exist.`);
      }
      const next: BiDashboard = {
        ...existing,
        name: input.name === undefined ? existing.name : requireText(input.name, 'name'),
        description: input.description === undefined ? existing.description : optionalText(input.description, 'description'),
        updatedAt: now(),
      };
      dashboards.set(id, next);
      return next;
    },

    async addCardToDashboard(actor, input) {
      requireCap(actor, 'reports.write');
      const dashboardId = requireId(input.dashboardId, 'dashboardId');
      const questionId = requireId(input.questionId, 'questionId');
      const dashboard = dashboards.get(dashboardId);
      if (dashboard === undefined) {
        throw new BiDashboardsAdapterError('NOT_FOUND', `dashboard "${dashboardId}" does not exist.`);
      }
      if (!questions.has(questionId)) {
        throw new BiDashboardsAdapterError('NOT_FOUND', `question "${questionId}" does not exist.`);
      }
      const row = requireSafeInt(input.row ?? 0, 'row', 0);
      const col = requireSafeInt(input.col ?? 0, 'col', 0);
      const sizeX = requireSafeInt(input.sizeX ?? 6, 'sizeX', 1);
      const sizeY = requireSafeInt(input.sizeY ?? 4, 'sizeY', 1);
      const card: BiDashboardCard = {
        id: `card-${nextCardSeq++}`,
        questionId,
        row,
        col,
        sizeX,
        sizeY,
      };
      const next: BiDashboard = {
        ...dashboard,
        cards: [...dashboard.cards, card],
        updatedAt: now(),
      };
      dashboards.set(dashboardId, next);
      return next;
    },
  };
}

function validateLiveBaseUrl(rawUrl: string | undefined): string {
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    throw new BiDashboardsAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BiDashboardsAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid absolute URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new BiDashboardsAdapterError('SECRET_REJECTED', 'liveBaseUrl must not embed credentials.');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new BiDashboardsAdapterError('MISCONFIGURED', 'liveBaseUrl must not include query or fragment.');
  }
  const isLoopback = parsed.hostname === 'localhost'
    || parsed.hostname === '127.0.0.1'
    || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new BiDashboardsAdapterError('MISCONFIGURED', 'liveBaseUrl must use https: (or loopback http:).');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

async function failFor(res: Response, what: string): Promise<never> {
  let detail = '';
  try {
    const parsed = parseJson(await res.text());
    if (isRecord(parsed) && typeof parsed['message'] === 'string' && findSecrets(parsed['message']).length === 0) {
      detail = parsed['message'];
    }
  } catch {
    detail = '';
  }
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new BiDashboardsAdapterError('DENIED', msg);
  if (res.status === 404) throw new BiDashboardsAdapterError('NOT_FOUND', msg);
  if (res.status === 400 || res.status === 422) throw new BiDashboardsAdapterError('BAD_INPUT', msg);
  throw new BiDashboardsAdapterError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live Metabase REST-shaped service. */
export function createBiDashboardsAdapter(cfg: BiDashboardsAdapterConfig): BiDashboardsPort {
  if (cfg.mode === 'twin') return createBiDashboardsTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new BiDashboardsAdapterError('MISCONFIGURED', 'requestTimeoutMs must be a positive integer.');
  }
  let token = '';
  if (cfg.apiTokenEnv !== undefined) {
    if (!ENV_NAME_RE.test(cfg.apiTokenEnv)) {
      throw new BiDashboardsAdapterError('MISCONFIGURED', 'apiTokenEnv must be an env var name.');
    }
    token = process.env[cfg.apiTokenEnv] ?? '';
  }
  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { 'x-api-key': token }),
  });

  const requestJson = async (
    url: string,
    init: { readonly method: string; readonly body?: string },
    what: string,
  ): Promise<unknown> => {
    const res = await (cfg.fetchImpl ?? fetch)(url, {
      method: init.method,
      headers: headers(),
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return failFor(res, what);
    return parseJson(await res.text());
  };

  return {
    async listQuestions(actor) {
      requireCap(actor, 'reports.read');
      const data = await requestJson(`${base}/api/card`, { method: 'GET' }, 'failed listing questions');
      if (!Array.isArray(data)) {
        throw new BiDashboardsAdapterError('UPSTREAM', 'questions response must be an array.');
      }
      return data.map((q, i) => decodeQuestion(q, `questions[${i}]`));
    },

    async createQuestion(actor, input) {
      requireCap(actor, 'reports.write');
      const name = requireText(input.name, 'name');
      const description = optionalText(input.description, 'description');
      const display = decodeDisplay(input.display ?? 'table', 'display');
      const databaseId = requireSafeInt(input.databaseId ?? DEFAULT_DATABASE_ID, 'databaseId', 1);
      const query = decodeQuery(input.query, 'query');
      const compiledSql = compileQuestionQuery(query);
      const columns = input.columns === undefined
        ? []
        : input.columns.map((c, i) => decodeColumn(c, `columns[${i}]`));
      const body = { name, description, display, databaseId, query, compiledSql, columns, ledgerSync: 'read-only' };
      const data = await requestJson(
        `${base}/api/card`,
        { method: 'POST', body: JSON.stringify(body) },
        'failed creating question',
      );
      return decodeQuestion(data, 'question');
    },

    async updateQuestion(actor, input) {
      requireCap(actor, 'reports.write');
      const id = requireId(input.id, 'id');
      const query = input.query === undefined ? undefined : decodeQuery(input.query, 'query');
      const body = {
        ...(input.name !== undefined ? { name: requireText(input.name, 'name') } : {}),
        ...(input.description !== undefined ? { description: optionalText(input.description, 'description') } : {}),
        ...(input.display !== undefined ? { display: decodeDisplay(input.display, 'display') } : {}),
        ...(query !== undefined ? { query, compiledSql: compileQuestionQuery(query) } : {}),
        ...(input.columns !== undefined
          ? { columns: input.columns.map((c, i) => decodeColumn(c, `columns[${i}]`)) }
          : {}),
      };
      const data = await requestJson(
        `${base}/api/card/${encodeURIComponent(id)}`,
        { method: 'PUT', body: JSON.stringify(body) },
        'failed updating question',
      );
      return decodeQuestion(data, 'question');
    },

    async runQuestion(actor, questionId) {
      requireCap(actor, 'reports.read');
      const id = requireId(questionId, 'questionId');
      const data = await requestJson(
        `${base}/api/card/${encodeURIComponent(id)}/query`,
        { method: 'POST', body: JSON.stringify({ ledgerSync: 'read-only' }) },
        'failed running question',
      );
      return decodeQuestionResult(data, 'result');
    },

    async listDashboards(actor) {
      requireCap(actor, 'reports.read');
      const data = await requestJson(`${base}/api/dashboard`, { method: 'GET' }, 'failed listing dashboards');
      if (!Array.isArray(data)) {
        throw new BiDashboardsAdapterError('UPSTREAM', 'dashboards response must be an array.');
      }
      return data.map((d, i) => decodeDashboard(d, `dashboards[${i}]`));
    },

    async createDashboard(actor, input) {
      requireCap(actor, 'reports.write');
      const name = requireText(input.name, 'name');
      const description = optionalText(input.description, 'description');
      const data = await requestJson(
        `${base}/api/dashboard`,
        { method: 'POST', body: JSON.stringify({ name, description }) },
        'failed creating dashboard',
      );
      return decodeDashboard(data, 'dashboard');
    },

    async updateDashboard(actor, input) {
      requireCap(actor, 'reports.write');
      const id = requireId(input.id, 'id');
      const body = {
        ...(input.name !== undefined ? { name: requireText(input.name, 'name') } : {}),
        ...(input.description !== undefined ? { description: optionalText(input.description, 'description') } : {}),
      };
      const data = await requestJson(
        `${base}/api/dashboard/${encodeURIComponent(id)}`,
        { method: 'PUT', body: JSON.stringify(body) },
        'failed updating dashboard',
      );
      return decodeDashboard(data, 'dashboard');
    },

    async addCardToDashboard(actor, input) {
      requireCap(actor, 'reports.write');
      const dashboardId = requireId(input.dashboardId, 'dashboardId');
      const questionId = requireId(input.questionId, 'questionId');
      const body = {
        questionId,
        row: requireSafeInt(input.row ?? 0, 'row', 0),
        col: requireSafeInt(input.col ?? 0, 'col', 0),
        sizeX: requireSafeInt(input.sizeX ?? 6, 'sizeX', 1),
        sizeY: requireSafeInt(input.sizeY ?? 4, 'sizeY', 1),
      };
      const data = await requestJson(
        `${base}/api/dashboard/${encodeURIComponent(dashboardId)}/cards`,
        { method: 'POST', body: JSON.stringify(body) },
        'failed adding card to dashboard',
      );
      return decodeDashboard(data, 'dashboard');
    },
  };
}
