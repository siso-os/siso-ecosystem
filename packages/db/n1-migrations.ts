// A rolling deploy runs the new schema under the previous release (N-1) for a while, and a rollback runs it for longer. So a migration may
// add what N-1 never looks at, and nothing else, unless the author says why it is safe. Two checks, both pure:
//   checkN1Sql          every statement is on the list of additive ones, or has the marker in the comment lines directly above it:
//                         -- previous-release-safe: nothing has read orders.note since release 41
//   checkMigrationsKept a migration that has landed never changes, moves or goes: some database has already run it
// The list says what is allowed, not what is dangerous, so SQL nobody thought of is refused rather than missed.
// `migrations-forward` in packages/gates also judges locks, timeouts and numbering; this one needs no config and no checkout.
import { migrationSha256 } from './block-migrations.ts';
import { splitSql } from './sql-safety-gate.ts';

export type N1Rule =
  | 'drop-table' | 'drop-column' | 'rename' | 'alter-type' | 'set-not-null' | 'not-null-without-default'
  | 'not-additive' | 'unreadable' | 'landed-changed' | 'landed-removed';
export interface N1Finding {
  readonly file: string;
  /** 1-based; 0 when the finding is about the whole file. */
  readonly line: number;
  readonly rule: N1Rule;
  readonly detail: string;
}
export interface N1Waiver { readonly file: string; readonly line: number; readonly rule: N1Rule; readonly reason: string }
export interface N1Report {
  readonly ok: boolean;
  readonly findings: readonly N1Finding[];
  /** Statements let through by a marker: the list a reviewer reads. */
  readonly waived: readonly N1Waiver[];
}
/** Path to source, for every migration in one tree. */
export type MigrationTree = Readonly<Record<string, string>>;

const MARKER = /^\s*--\s*previous-release-safe:\s*(.*?)\s*$/i;
const MIN_REASON = 12;

const WHY: Readonly<Record<N1Rule, string>> = {
  'drop-table': 'the previous release still reads this table: drop it a release after the last reader is gone',
  'drop-column': 'the previous release still selects this column: drop it a release after the last reader is gone',
  rename: 'the previous release still uses the old name: add the new one, write both, drop the old one later',
  'alter-type': 'the previous release still binds the old type: add a new column or type, backfill, switch, drop the old one later',
  'set-not-null': 'the previous release may still write NULL here: do it a release after every writer sets a value',
  'not-null-without-default': 'every insert from the previous release leaves this column out and fails: give it a DEFAULT or make it nullable',
  'not-additive': 'not on the list of statements known to leave the previous release alone',
  unreadable: 'this SQL cannot be read with certainty (a backslash string or an unclosed quote)',
  'landed-changed': 'this migration has landed: databases that ran it will never see the edit. Write a new one',
  'landed-removed': 'this migration has landed: a new database would come out different without it. Put it back',
};

const NAME = String.raw`(?:"\w+"|[a-z_][\w$]*)`;
const TABLE = String.raw`(${NAME}(?:\.${NAME})?)`;
const re = (source: string): RegExp => new RegExp(source, 'i');
const CREATE_TABLE = re(String.raw`^CREATE TABLE (IF NOT EXISTS )?${TABLE} ?\(`);
const ALTER_TABLE = re(String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${TABLE} (.+)$`);
const DROP_TABLE = re(String.raw`^DROP TABLE (?:IF EXISTS )?${TABLE}(?: CASCADE| RESTRICT)?$`);
const CREATE_INDEX = re(String.raw`^CREATE (UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(?:${NAME} )?ON (?:ONLY )?${TABLE}\b`);
const ADD_COLUMN = re(String.raw`^ADD (?:COLUMN )?(?:IF NOT EXISTS )?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b)${NAME} \S`);
const DROPS_COLUMN = /^DROP (?!CONSTRAINT\b|DEFAULT\b|NOT NULL\b|EXPRESSION\b|IDENTITY\b)/i;

const ADDITIVE: readonly RegExp[] = [
  /^(?:BEGIN|COMMIT)$/i,
  // Any other SET changes how the statements after it are read.
  /^SET (?:LOCAL |SESSION )?(?:lock_timeout|statement_timeout) ?(?:=|TO\b) ?(?:''|\w+)$/i,
  re(String.raw`^CREATE (?:SCHEMA|SEQUENCE|EXTENSION) (?:IF NOT EXISTS )?${NAME}(?:\.${NAME})?(?! ?\.)(?! .*\b(?:CREATE|GRANT)\b)`),
  re(String.raw`^CREATE TYPE ${TABLE} AS\b`),
  re(String.raw`^CREATE VIEW ${TABLE}\b`),
  /^COMMENT ON /i,
  /^GRANT /i,
];
/** Rows of plain values. A query or a function call in there can do anything. */
const INSERT = re(String.raw`^INSERT INTO ${TABLE}(?: ?\([^()]*\))? VALUES ?(.+)$`);
const INSERT_UNSAFE = /\b(?:SELECT|UPDATE)\b|\b(?!(?:now|gen_random_uuid|conflict|values)\b)[\w$"]+ ?\(/i;

/** Strings become '' and quoted names lose anything that could be mistaken for SQL. Null when a quote is left over. */
function mask(text: string): string | null {
  if (/(?<![\w$])E'[^']*\\/i.test(text)) return null;
  const masked = text.replace(/'(?:[^']|'')*'|"((?:[^"]|"")*)"/g, (_, name?: string) => (
    name === undefined ? "''" : `"_${name.replace(/\W/g, (c) => `_${c.charCodeAt(0)}_`)}"`));
  return /['"]/.test(masked.replace(/''|"_\w*"/g, '')) ? null : masked;
}

/** Only an unquoted name ignores case. */
const tableKey = (name: string): string => name.replace(/"\w+"|\w+/g, (n) => (n.startsWith('"') ? n : n.toLowerCase()));

/** The actions of one ALTER TABLE: split at commas outside brackets, so `numeric(10, 2)` stays whole. */
function actionsOf(list: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) { out.push(list.slice(from, i).trim()); from = i + 1; }
  }
  return [...out, list.slice(from).trim()];
}

function judgeAction(action: string): N1Rule | null {
  if (/^RENAME\b/i.test(action)) return 'rename';
  if (DROPS_COLUMN.test(action)) return 'drop-column';
  if (/^ALTER\b.* TYPE\b/i.test(action)) return 'alter-type';
  if (/^ALTER\b.* SET NOT NULL$/i.test(action)) return 'set-not-null';
  if (!ADD_COLUMN.test(action)) return 'not-additive';
  // One default value for every N-1 insert: the second would collide.
  if (/\bUNIQUE\b|\bPRIMARY KEY\b/i.test(action)) return 'not-additive';
  const fills = /(?<!\bSET )\bDEFAULT (?!NULL\b)|\bGENERATED\b|\b(?:small|big)?serial\d?\b/i.test(action);
  return /\bNOT NULL\b/i.test(action) && !fills ? 'not-null-without-default' : null;
}

/** Why this statement can break N-1, or null. `fresh` holds the tables this file has made so far: N-1 has never heard of them. */
function judge(sql: string, fresh: Set<string>): N1Rule | null {
  const isFresh = (table: string | undefined): boolean => fresh.has(tableKey(table ?? ''));
  const created = CREATE_TABLE.exec(sql);
  if (created !== null) {
    if (/\) ?AS\b|\bINHERITS\b/i.test(sql)) return 'not-additive';
    // IF NOT EXISTS may have found an old table, so what follows is not on a new one.
    if (created[1] === undefined) fresh.add(tableKey(created[2] ?? ''));
    return null;
  }
  const altered = ALTER_TABLE.exec(sql);
  if (altered !== null) {
    if (isFresh(altered[1])) return null;
    return actionsOf(altered[2] ?? '').map(judgeAction).find((rule) => rule !== null) ?? null;
  }
  if (/^DROP TABLE\b/i.test(sql)) return isFresh(DROP_TABLE.exec(sql)?.[1]) ? null : 'drop-table';
  const indexed = CREATE_INDEX.exec(sql);
  if (indexed !== null) return indexed[1] === undefined || isFresh(indexed[2]) ? null : 'not-additive';
  const inserted = INSERT.exec(sql);
  if (inserted !== null) return INSERT_UNSAFE.test(inserted[2] ?? '') ? 'not-additive' : null;
  if (/^ALTER TYPE\b/i.test(sql)) return 'alter-type';
  if (/^ALTER\b.*\bRENAME\b/i.test(sql)) return 'rename';
  return ADDITIVE.some((allowed) => allowed.test(sql)) ? null : 'not-additive';
}

/** The marker's reason in the comment lines directly above `line`, or null. */
function reasonAbove(lines: readonly string[], line: number): string | null {
  for (let i = line - 2; i >= 0; i--) {
    const text = lines[i] ?? '';
    if (!/^\s*--/.test(text)) return null;
    const reason = MARKER.exec(text)?.[1];
    if (reason !== undefined) return reason.length >= MIN_REASON ? reason : null;
  }
  return null;
}

const report = (findings: readonly N1Finding[], waived: readonly N1Waiver[]): N1Report => ({ ok: findings.length === 0, findings, waived });

/** Can the previous release keep running once this migration has? */
export function checkN1Sql(file: string, source: string): N1Report {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const findings: N1Finding[] = [], waived: N1Waiver[] = [], fresh = new Set<string>();
  for (const statement of splitSql(text)) {
    const sql = mask(statement.text);
    const rule = sql === null ? 'unreadable' : judge(sql, fresh);
    if (rule === null) continue;
    const { line } = statement, reason = rule === 'unreadable' ? null : reasonAbove(lines, line);
    if (reason === null) findings.push({ file, line, rule, detail: WHY[rule] });
    else waived.push({ file, line, rule, reason });
  }
  return report(findings, waived);
}

/** `base` is the tree that has shipped. Line endings and outer blank space do not count; anything else does, comments too. */
export function checkMigrationsKept(base: MigrationTree, head: MigrationTree): N1Finding[] {
  return Object.entries(base).flatMap(([file, landed]): N1Finding[] => {
    const now = Object.hasOwn(head, file) ? head[file] : undefined;
    if (now === undefined) return [{ file, line: 0, rule: 'landed-removed', detail: WHY['landed-removed'] }];
    if (migrationSha256(now) === migrationSha256(landed)) return [];
    return [{ file, line: 0, rule: 'landed-changed', detail: WHY['landed-changed'] }];
  });
}

/** Both checks for one change. History is left alone: only the migrations `base` does not have are read. */
export function verifyN1Migrations(base: MigrationTree, head: MigrationTree): N1Report {
  const added = Object.entries(head).filter(([file]) => !Object.hasOwn(base, file)).map(([file, source]) => checkN1Sql(file, source));
  return report([...checkMigrationsKept(base, head), ...added.flatMap((r) => r.findings)], added.flatMap((r) => r.waived));
}
