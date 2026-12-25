// Migrations counted per owner, not per database: every block or extension has its own `0001`, `0002`, ... in one ledger table keyed by
// (owner, version), so two that ship the same number never meet. A pure plan holds the statements; one executor runs it on Postgres, one
// on SQLite. A run is one transaction: every pending migration and its ledger row commit together, or none do.
//   Postgres   an advisory lock makes runners queue; `client` must be ONE session with no transaction open (a pool hands out several)
//   SQLite     BEGIN IMMEDIATE takes the write lock before the ledger is read
// Everything is checked before the first migration runs: names, checksums, taken steps, destructive SQL.
import { sha256 } from '../contract/contract.api.ts';
import type { Brand } from '../contract/contract.api.ts';

export type MigrationDialect = 'postgres' | 'sqlite';
export type MigrationErrorCode =
  | 'MIGRATION_BAD_OWNER' | 'MIGRATION_BAD_VERSION' | 'MIGRATION_BAD_SCHEMA' | 'MIGRATION_BAD_SQL' | 'MIGRATION_STEP_TAKEN'
  | 'MIGRATION_CHECKSUM_MISMATCH' | 'MIGRATION_DESTRUCTIVE' | 'MIGRATION_TRANSACTION_CONTROL' | 'MIGRATION_NO_FREE_STEP';

export class BlockMigrationError extends Error {
  override readonly name = 'BlockMigrationError';
  readonly code: MigrationErrorCode;
  constructor(code: MigrationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}
const refuse = (code: MigrationErrorCode, message: string): never => { throw new BlockMigrationError(code, message); };

export interface AdditiveOptions { readonly allowDestructive?: boolean }
export interface BlockMigration extends AdditiveOptions {
  /** `0004` or `0004_add_index`. The four digits are the step, and one owner uses a step once. */
  readonly version: string;
  readonly sql: string;
}
export interface PlanOptions {
  /** Postgres only: schemas for SET LOCAL search_path. The ledger lives in the first. */
  readonly searchPath?: readonly string[];
}
export interface RunOptions extends PlanOptions { readonly now?: () => Date }

export interface PlannedQuery { readonly text: string; readonly params: readonly string[] }
export interface PlannedStep {
  readonly version: string;
  readonly sha256: string;
  readonly allowDestructive: boolean;
  readonly sql: string;
}
export interface MigrationPlan {
  readonly dialect: MigrationDialect;
  readonly owner: string;
  readonly begin: string;
  /** After begin, in order: the lock, the search path, the ledger table. */
  readonly prelude: readonly PlannedQuery[];
  readonly readApplied: PlannedQuery;
  readonly steps: readonly PlannedStep[];
  /** Before each step, so a migration that moves the search path cannot move the next one. */
  readonly beforeStep: readonly PlannedQuery[];
  /** Takes owner, version, sha256, applied_at. */
  readonly recordSql: string;
}
export interface PendingSteps {
  readonly pending: readonly PlannedStep[];
  readonly skipped: readonly string[];
  /** In the ledger but not shipped any more, such as after a rollback to an older release. */
  readonly unlisted: readonly string[];
}
export interface MigrationResult {
  readonly owner: string;
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  readonly unlisted: readonly string[];
}

const LEDGER = '_block_migrations';
const OWNER = /^[a-z][a-z0-9_-]{0,62}$/;
const VERSION = /^[0-9]{4}(?:_[a-z0-9_]+)?$/;
const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

type Name = Brand<string, 'Name'>;
/** The one thing written into a statement is a checked name or a placeholder; every value is a parameter. */
const sql = (text: TemplateStringsArray, ...names: readonly Name[]): string => String.raw({ raw: text }, ...names);
const schemaName = (schema: string): Name =>
  SCHEMA.test(schema) ? `"${schema}"` as Name : refuse('MIGRATION_BAD_SCHEMA', `${JSON.stringify(schema)} is not a plain schema name`);
const placeholders = (dialect: MigrationDialect, count: number): Name =>
  Array.from({ length: count }, (_, i) => (dialect === 'postgres' ? `$${i + 1}` : '?')).join(', ') as Name;

const checkOwner = (owner: string): string =>
  OWNER.test(owner) ? owner : refuse('MIGRATION_BAD_OWNER', `${JSON.stringify(owner)} must match ${OWNER.source}`);
const checkVersion = (version: string): string =>
  VERSION.test(version) ? version : refuse('MIGRATION_BAD_VERSION', `${JSON.stringify(version)} must look like 0004 or 0004_add_index`);
const stepOf = (version: string): string => version.slice(0, 4);

/** Line endings, a BOM and outer blank space do not count. Anything else does: inner space may sit inside a string. */
export const normalizeMigrationSql = (source: string): string => source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
export const migrationSha256 = (source: string): string => sha256(normalizeMigrationSql(source));

const badSql = (what: string): never => refuse('MIGRATION_BAD_SQL', `${what}, so the SQL cannot be checked`);

/** Where the quoted run that opens at `at` ends. A doubled quote continues it; a backslash escapes only in an E'' string. */
function quoteEnd(source: string, at: number, escapes: boolean): number {
  const quote = source[at];
  for (let i = at + 1; i < source.length; i++) {
    if (escapes && source[i] === '\\') i++;
    else if (source[i] === quote) {
      if (source[i + 1] !== quote) return i + 1;
      i++;
    }
  }
  return badSql(`an unclosed ${quote ?? 'quote'}`);
}

/** Only what can run: comments become a space, strings '' and quoted names "q". A $$ body is code, so it is kept, strings and all. */
function codeOnly(source: string): string {
  let out = '', i = 0;
  while (i < source.length) {
    const c = source[i] ?? '', two = source.slice(i, i + 2);
    const tag = c === '$' && !/[\w$]$/.test(out) ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(source.slice(i))?.[0] : undefined;
    if (two === '--') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
    } else if (two === '/*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return badSql('an unclosed comment');
      // Postgres nests comments and SQLite does not: what one skips, the other runs.
      if (source.slice(i + 2, end).includes('/*')) return badSql('a comment inside a comment');
      out += ' ';
      i = end + 2;
    } else if (tag !== undefined) {
      const end = source.indexOf(tag, i + tag.length);
      if (end < 0) return badSql(`an unclosed ${tag}`);
      const body = source.slice(i + tag.length, end).replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
      out += ` $body$ ${body.replaceAll(';', ' ')} $body$ `;
      i = end + tag.length;
    } else if (c === "'" || c === '"' || c === '`') {
      i = quoteEnd(source, i, c === "'" && /(?:^|[^\w$])e$/i.test(out));
      out += c === "'" ? "''" : '"q"';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
const statements = (source: string): string[] => codeOnly(source).split(';').map((s) => s.trim().replace(/\s+/g, ' ')).filter((s) => s !== '');

const DESTRUCTIVE: readonly (readonly [what: string, pattern: RegExp])[] = [
  ['DROP TABLE', /\bDROP (?:FOREIGN )?TABLE\b/i],
  ['DROP SCHEMA or DATABASE', /\bDROP (?:SCHEMA|DATABASE|OWNED)\b/i],
  ['DROP COLUMN', /\bDROP COLUMN\b/i],
  // COLUMN is optional in both databases: ALTER TABLE t DROP c.
  ['DROP COLUMN', /\bALTER (?:FOREIGN )?TABLE\b.*\bDROP (?!CONSTRAINT\b|DEFAULT\b|NOT NULL\b|EXPRESSION\b|IDENTITY\b)["\w]/i],
  // Not the privilege or the trigger event: REVOKE TRUNCATE ON, BEFORE TRUNCATE OR.
  ['TRUNCATE', /\bTRUNCATE\b(?! ?(?:\(|,|ON\b|OR\b))/i],
];

/** Throws MIGRATION_DESTRUCTIVE when the SQL drops a table or a column, or truncates, unless the migration says it means to. */
export function assertAdditiveMigration(source: string, opts: AdditiveOptions = {}): void {
  if (opts.allowDestructive === true) return;
  for (const statement of statements(source)) {
    const hit = DESTRUCTIVE.find(([, pattern]) => pattern.test(statement));
    if (hit) refuse('MIGRATION_DESTRUCTIVE', `${hit[0]} in "${statement.slice(0, 80)}": set allowDestructive: true if this is meant`);
  }
}

/** A COMMIT inside a migration would end the run's transaction and leave half of it behind. */
function assertNoTransactionControl(version: string, source: string): void {
  const all = statements(source);
  if (all.length === 0) refuse('MIGRATION_BAD_SQL', `${version} has no statement`);
  let inBody = false; // CREATE TRIGGER ... BEGIN a; b; END, where END closes the body
  for (const statement of all) {
    if (/^CREATE\b.*\bBEGIN\b/i.test(statement)) inBody = true;
    else if (inBody && /^END$/i.test(statement)) inBody = false;
    else if (/^(?:BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE TRANSACTION)\b/i.test(statement)) {
      refuse('MIGRATION_TRANSACTION_CONTROL', `${version} runs "${statement.slice(0, 40)}": the runner owns the transaction`);
    }
  }
}

/** `desiredPrefix` if its step is free, else the next free one: an applied step keeps its number and the newcomer moves. */
export function suggestNextVersion(existingVersions: readonly string[], desiredPrefix: string): string {
  const taken = new Set(existingVersions.map((v) => stepOf(checkVersion(v))));
  const suffix = checkVersion(desiredPrefix).slice(4);
  for (let n = Number(stepOf(desiredPrefix)); n <= 9999; n++) {
    const step = String(n).padStart(4, '0');
    if (!taken.has(step)) return step + suffix;
  }
  return refuse('MIGRATION_NO_FREE_STEP', `every step from ${stepOf(desiredPrefix)} to 9999 is taken`);
}

function planSteps(migrations: readonly BlockMigration[]): PlannedStep[] {
  const seen = new Map<string, string>();
  for (const { version, sql: source } of migrations) {
    const step = stepOf(checkVersion(version)), other = seen.get(step);
    if (other !== undefined) refuse('MIGRATION_STEP_TAKEN', `${other} and ${version} are both step ${step}`);
    seen.set(step, version);
    assertNoTransactionControl(version, source);
  }
  return migrations
    .map((m) => ({ version: m.version, sha256: migrationSha256(m.sql), allowDestructive: m.allowDestructive === true, sql: m.sql }))
    .toSorted((a, b) => (a.version < b.version ? -1 : 1));
}

/** Every statement a run will send, with nothing sent yet. Only checked names are written into SQL; every value is a parameter. */
export function planBlockMigrations(
  dialect: MigrationDialect, owner: string, migrations: readonly BlockMigration[], opts: PlanOptions = {},
): MigrationPlan {
  checkOwner(owner);
  const pg = dialect === 'postgres', path = opts.searchPath?.map(schemaName);
  if (path !== undefined && (!pg || path.length === 0)) refuse('MIGRATION_BAD_SCHEMA', 'searchPath is for Postgres and names at least one schema');
  const ledger = (path?.[0] === undefined ? LEDGER : `${path[0]}.${LEDGER}`) as Name;
  const setPath = path ? [{ text: sql`SET LOCAL search_path TO ${path.join(', ') as Name}`, params: [] }] : [];
  return {
    dialect, owner,
    // READ COMMITTED: under a stricter default the snapshot would be older than the lock, and miss what the last runner applied.
    begin: pg ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN IMMEDIATE',
    prelude: [
      // One lock per ledger, not per owner: two owners creating the ledger at once would collide.
      ...(pg ? [{ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [ledger] }] : []),
      ...setPath,
      {
        text: sql`CREATE TABLE IF NOT EXISTS ${ledger} (
  owner TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (owner, version)
)`,
        params: [],
      },
    ],
    readApplied: {
      text: sql`SELECT version, sha256 FROM ${ledger} WHERE owner = ${placeholders(dialect, 1)} ORDER BY version`,
      params: [owner],
    },
    steps: planSteps(migrations),
    beforeStep: setPath,
    recordSql: sql`INSERT INTO ${ledger} (owner, version, sha256, applied_at) VALUES (${placeholders(dialect, 4)})`,
  };
}

/** Sorts the plan's steps against this owner's ledger rows. Throws before anything runs if one was edited, renamed or is destructive. */
export function pendingSteps(plan: MigrationPlan, rows: readonly Readonly<Record<string, unknown>>[]): PendingSteps {
  const applied = new Map(rows.map((r) => [String(r['version']), String(r['sha256'])]));
  const versionAt = new Map([...applied.keys()].map((v) => [stepOf(v), v]));
  const pending: PlannedStep[] = [], skipped: string[] = [];
  for (const step of plan.steps) {
    const was = applied.get(step.version), holder = versionAt.get(stepOf(step.version));
    if (was === step.sha256) { skipped.push(step.version); continue; }
    if (was !== undefined) {
      refuse('MIGRATION_CHECKSUM_MISMATCH', `${plan.owner}/${step.version} was applied as ${was} and is now ${step.sha256}: ship a new version`);
    }
    if (holder !== undefined) {
      const free = suggestNextVersion([...applied.keys(), ...plan.steps.map((s) => s.version)], step.version);
      refuse('MIGRATION_STEP_TAKEN', `${plan.owner}/${step.version}: ${holder} already holds that step, use ${free}`);
    }
    assertAdditiveMigration(step.sql, step);
    pending.push(step);
  }
  const shipped = new Set(plan.steps.map((s) => s.version));
  return { pending, skipped, unlisted: [...applied.keys()].filter((v) => !shipped.has(v)) };
}

const recordParams = (plan: MigrationPlan, step: PlannedStep, now: () => Date): string[] =>
  [plan.owner, step.version, step.sha256, now().toISOString()];
const resultOf = (plan: MigrationPlan, { pending, skipped, unlisted }: PendingSteps): MigrationResult =>
  ({ owner: plan.owner, applied: pending.map((s) => s.version), skipped, unlisted });
const systemNow = (): Date => new Date();
const bothFailed = (error: unknown, rollback: unknown): AggregateError =>
  new AggregateError([error, rollback], 'block migrations: the run failed, and so did its ROLLBACK', { cause: error });

/** The part of node:sqlite's DatabaseSync this needs. */
export interface SqliteMigrationDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: string[]): unknown[]; run(...params: string[]): unknown };
}

/** Applies what `owner` has pending. Throws and changes nothing if any of it is refused or fails. */
export function applySqliteMigrations(
  db: SqliteMigrationDb, owner: string, migrations: readonly BlockMigration[], opts: Pick<RunOptions, 'now'> = {},
): MigrationResult {
  const plan = planBlockMigrations('sqlite', owner, migrations);
  const all = (q: PlannedQuery) => db.prepare(q.text).all(...q.params) as Readonly<Record<string, unknown>>[];
  db.exec(plan.begin); // outside the try: if the caller has a transaction open this throws, and theirs is not ours to roll back
  try {
    for (const q of plan.prelude) all(q);
    const todo = pendingSteps(plan, all(plan.readApplied));
    for (const step of todo.pending) {
      db.exec(step.sql);
      db.prepare(plan.recordSql).run(...recordParams(plan, step, opts.now ?? systemNow));
    }
    db.exec('COMMIT');
    return resultOf(plan, todo);
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (rollback) { throw bothFailed(error, rollback); }
    throw error;
  }
}

/** One Postgres session, in node-postgres's shape. Called without `params` it must accept several statements in one text. */
export interface PgMigrationClient {
  query(text: string, params?: string[]): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
}

/** Applies what `owner` has pending. Rejects and changes nothing if any of it is refused or fails. */
export async function applyPgMigrations(
  client: PgMigrationClient, owner: string, migrations: readonly BlockMigration[], opts: RunOptions = {},
): Promise<MigrationResult> {
  const plan = planBlockMigrations('postgres', owner, migrations, opts);
  const send = (q: PlannedQuery) => (q.params.length === 0 ? client.query(q.text) : client.query(q.text, [...q.params]));
  await client.query(plan.begin);
  try {
    for (const q of plan.prelude) await send(q);
    const todo = pendingSteps(plan, (await send(plan.readApplied)).rows);
    for (const step of todo.pending) {
      for (const q of plan.beforeStep) await send(q);
      await client.query(step.sql);
      await client.query(plan.recordSql, recordParams(plan, step, opts.now ?? systemNow));
    }
    await client.query('COMMIT');
    return resultOf(plan, todo);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollback) { throw bothFailed(error, rollback); }
    throw error;
  }
}
