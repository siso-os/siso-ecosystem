// migrations-forward: migrations only move forward, and each one leaves the previous release (N-1) able to run.
// Folders come from config (`migrations.dirs`, each with its own numbering, pinned duplicates and gap rule) plus every
// folder holding .sql files at or below a directory named `migrations` (`migrations.discover`: db/migrations/box and
// db/migrations/platform are two folders), so a moved or per-database tree is never silently skipped.
// Shipped history: `migrations.frozenLedger` names a JSON ledger pinning each shipped file by sha256 with the hits it
// shipped with (`buildFrozenLedger` writes one). Those hits stay quiet; a new hit, or an edit to a pinned file, is red.
// Structure:
//   migrations/bad-name          not <number>_<name>.sql in the folder's numbering (sequence: 0001_x.sql; timestamp:
//                                YYYYMMDDHHMMSS_x.sql)
//   migrations/duplicate-number  two files share a number not in `pinnedDuplicates`
//   migrations/stale-pin         a pinned duplicate is no longer duplicated (warn): drop the pin
//   migrations/gap               numbering skips a number (unless allowGaps)
// Previous-release rules, ported from a production sql-lint (a statement on an object this same file creates
// is exempt; text in string literals and $$ bodies is never read as SQL):
//   drop-table, drop-column, alter-column-type, rename, add-not-null-no-default, set-not-null, n-minus-1
//   index-not-concurrent         CREATE INDEX without CONCURRENTLY on an existing table holds its writes
//   constraint-not-valid         ADD CONSTRAINT .. FOREIGN KEY / CHECK without NOT VALID scans the table under lock
//   missing-lock-timeout, missing-statement-timeout
//                                a locking statement in a folder whose runner does not set the timeouts, with no SET
// A statement is accepted when the comment lines just above it say `-- <allowMarker> allow <rule> <12+ char reason>`
// (or `safe-for-n-minus-1 <reason>`); drops and renames also pass when the file's first line is
// `-- <contractMarker> <what stopped using it>` (the expand/contract step).
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { isRecord, parseJson, sha256, writeFileWhole } from '../../contract/contract.api.ts';
import type { MigrationDir } from '../config.ts';
import { finder } from '../types.ts';
import type { Finding, Gate } from '../types.ts';

const ID = 'migrations-forward';
const SEE = 'packages/gates/gates/migrations-forward.ts';

const NAME = {
  sequence: /^(\d{4,})_[A-Za-z0-9][\w.-]*\.sql$/,
  timestamp: /^(\d{14})_[A-Za-z0-9][\w.-]*\.sql$/,
};

const RULES: Readonly<Record<string, string>> = {
  'drop-table': 'DROP TABLE is a contract step: N-1 still reads the table after a rollback. Ship it a release after nothing reads it.',
  'drop-column': 'DROP COLUMN is a contract step: N-1 still selects it. Stop reading it first; drop it a release later.',
  'alter-column-type': 'ALTER COLUMN .. TYPE rewrites the table under an exclusive lock and N-1 may bind the old type: add a column, backfill, switch readers.',
  rename: 'RENAME breaks N-1 code that still names the old one: add the new name, dual-write, drop the old one later.',
  'add-not-null-no-default': 'ADD COLUMN .. NOT NULL without DEFAULT fails every N-1 insert that omits it: add it nullable or with a DEFAULT.',
  'set-not-null': 'SET NOT NULL fails N-1 inserts that leave it null, and scans the table under lock: add CHECK (col IS NOT NULL) NOT VALID, VALIDATE it, then SET NOT NULL a release later once every writer sets it.',
  'n-minus-1': 'N-1 keeps executing this after a code rollback (a replaced function, a policy, a revoked privilege): say why N-1 is safe.',
  'index-not-concurrent': 'CREATE INDEX without CONCURRENTLY blocks writes while it builds: use CONCURRENTLY outside a transaction, or say why the table is small.',
  'constraint-not-valid': 'ADD CONSTRAINT .. FOREIGN KEY / CHECK validates every row under lock: add it NOT VALID, then VALIDATE CONSTRAINT in a later statement.',
  'missing-lock-timeout': 'A locking statement with no lock_timeout can queue every reader behind it: SET lock_timeout = \'3s\' at the top of the file.',
  'missing-statement-timeout': 'A locking statement with no statement_timeout can hold its lock indefinitely: SET statement_timeout = \'60s\' at the top of the file.',
};
const CONTRACT_RULES = new Set(['drop-table', 'drop-column', 'rename']);

interface Statement {
  readonly sql: string;
  readonly line: number;
  readonly notes: readonly string[];
}

const LEADING_COMMENT = /^\s*--/;
const COMMENT_LINE = /--[^\n]*/g;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const LEADING_TRIVIA = /^(?:\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/;

let last: { readonly text: string; readonly out: readonly Statement[] } | null = null; // a migration's text is asked about twice in a row
/** Statements of a SQL text, with comments, strings and dollar-quoted bodies kept whole (Acme sql-lint's splitter). */
export function statements(text: string): readonly Statement[] {
  if (last?.text !== text) last = { text, out: split(text) };
  return last.out;
}
function isDollarTagStart(ch: number): boolean {
  return ch === 36 || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}
function isDollarTagChar(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}
function split(text: string): Statement[] {
  const out: Statement[] = [];
  const len = text.length;
  let i = 0;
  let start = 0;
  let line = 1;
  let startLine = 1;
  const newlines = (a: number, b: number): number => {
    let n = 0;
    for (let k = a; k < b; k++) if (text.charCodeAt(k) === 10) n++;
    return n;
  };
  const flush = (end: number): void => {
    const sql = text.slice(start, end);
    const hasComments = sql.includes('--') || sql.includes('/*');
    const body = (hasComments ? sql.replace(COMMENT_LINE, '').replace(BLOCK_COMMENT, '') : sql).trim();
    if (!body) return;
    let lead = 0;
    if (hasComments) {
      lead = sql.length - sql.replace(LEADING_TRIVIA, '').length;
    } else {
      while (lead < sql.length && /\s/.test(sql[lead] ?? '')) lead++;
    }
    const firstOffset = start + lead;
    const first = startLine + newlines(start, firstOffset);
    const notes: string[] = [];
    let endLine = firstOffset > 0 ? text.lastIndexOf('\n', firstOffset - 1) : -1;
    while (endLine >= 0) {
      const prevNl = endLine > 0 ? text.lastIndexOf('\n', endLine - 1) : -1;
      const lineText = text.slice(prevNl + 1, endLine);
      if (!LEADING_COMMENT.test(lineText)) break;
      notes.unshift(lineText.trim());
      endLine = prevNl;
    }
    out.push({ sql: body, line: first, notes });
  };
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 10) { line++; i++; continue; }
    if (c === 45 && text.charCodeAt(i + 1) === 45) {
      const nl = text.indexOf('\n', i + 2);
      i = nl < 0 ? len : nl;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const e = text.indexOf('*/', i + 2);
      const to = e < 0 ? len : e + 2;
      line += newlines(i, to);
      i = to;
      continue;
    }
    if (c === 39 || c === 34) {
      let j = i + 1;
      while (j < len) {
        if (text.charCodeAt(j) === c) {
          if (text.charCodeAt(j + 1) === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      const to = j < len ? j + 1 : len;
      line += newlines(i, to);
      i = to;
      continue;
    }
    if (c === 36) {
      const n = text.charCodeAt(i + 1);
      if (isDollarTagStart(n)) {
        let k = i + 1;
        while (k < len && k - i <= 63) {
          const ch = text.charCodeAt(k);
          if (ch === 36) break;
          if (!isDollarTagChar(ch)) { k = -1; break; }
          k++;
        }
        if (k > i && k < len && text.charCodeAt(k) === 36) {
          const tag = text.slice(i, k + 1);
          const e = text.indexOf(tag, k + 1);
          const to = e < 0 ? len : e + tag.length;
          line += newlines(i, to);
          i = to;
          continue;
        }
      }
    }
    if (c === 59) { flush(i); start = i + 1; startLine = line; i++; continue; }
    i++;
  }
  flush(len);
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?`;
const norm = (name: string): string => name.replace(/"/g, '').replace(/\s+/g, '').toLowerCase();
const bare = (name: string): string => norm(name).split('.').pop() ?? '';
const SINGLE_QUOTED = /(?:\b[eE])?'(?:[^'\\]|''|\\.)*'/g;
const DOLLAR_QUOTED = /\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g;
/** SQL single-quoted literals emptied, and $$ bodies emptied: what a string says is data, never a statement. */
const strings = (sql: string): string => {
  let out = sql;
  if (out.includes("'")) out = out.replace(SINGLE_QUOTED, "''");
  if (out.includes('$')) out = out.replace(DOLLAR_QUOTED, '$$$$');
  return out;
};
const FN = new RegExp(String.raw`^create\s+(or\s+replace\s+)?(?:function|procedure)\s+(${IDENT})`, 'i');
const ALTER = new RegExp(String.raw`^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${IDENT})\s+(.*)$`, 'is');
const ADD = /^\s*add\s+(?!constraint\b|primary\b|unique\b|foreign\b|check\b|exclude\b)(?:column\s+)?(?:if\s+not\s+exists\s+)?("[^"]+"|[\w$]+)\s*(.*)$/is;
const CREATE_OBJ = new RegExp(String.raw`^create\s+(?:unlogged\s+|temp(?:orary)?\s+)?(?:table|sequence|(?:materialized\s+)?view)\s+(?:if\s+not\s+exists\s+)?(${IDENT})`, 'i');
const COL = '("[^"]+"|[\\w$]+)';
const DROP_TABLE = new RegExp(String.raw`^drop\s+table\s+(?:if\s+exists\s+)?(${IDENT}(?:\s*,\s*${IDENT})*)`, 'i');
const DROP_COLUMN = new RegExp(String.raw`^\s*drop\s+(?!constraint\b|default\b|not\s+null\b|identity\b|expression\b)(?:column\s+)?(?:if\s+exists\s+)?${COL}`, 'i');
const ALTER_TYPE = new RegExp(String.raw`^\s*alter\s+(?:column\s+)?${COL}\s+(?:set\s+data\s+)?type\b`, 'i');
const SET_NOT_NULL = new RegExp(String.raw`^\s*alter\s+(?:column\s+)?${COL}\s+set\s+not\s+null\b`, 'i');
const RENAME_COL = new RegExp(String.raw`^\s*rename\s+(?:column\s+)?${COL}\s+to\b`, 'i');
const ADD_CONSTRAINT = /^\s*add\s+(?:constraint\s+(?:"[^"]+"|[\w$]+)\s+)?(foreign\s+key|check)\b/i;
const RENAME_OTHER = new RegExp(String.raw`^alter\s+(?:view|materialized\s+view|sequence|index|function|procedure|type|schema)\s+(?:if\s+exists\s+)?(${IDENT}).*\brename\b`, 'i');
const CREATE_INDEX = new RegExp(String.raw`^create\s+(?:unique\s+)?index\s+(?!concurrently\b)(?:if\s+not\s+exists\s+)?(?:${IDENT}\s+)?on\s+(?:only\s+)?(${IDENT})`, 'i');
const REPLACE_FN = new RegExp(String.raw`^create\s+or\s+replace\s+(?:function|procedure)\s+(${IDENT})`, 'i');
const DROP_FN = new RegExp(String.raw`^drop\s+(?:function|procedure)\s+(?:if\s+exists\s+)?(${IDENT})`, 'i');
const POLICY = new RegExp(String.raw`^(?:create|alter|drop)\s+policy\s+(?:if\s+exists\s+)?(?:${IDENT})\s+on\s+(${IDENT})`, 'i');
const LOCK_TIMEOUT = /\bset\s+(?:local\s+)?lock_timeout\b/i;
const STATEMENT_TIMEOUT = /\bset\s+(?:local\s+)?statement_timeout\b/i;
const TXN_CTRL = /^(?:begin|commit|start transaction|end)$/i;
const RENAME_TO_OR_CONSTRAINT = /^\s*rename\s+(?:to|constraint)\b/i;
const NOT_NULL = /\bnot\s+null\b/i;
const DEFAULT_OR_GEN = /\bdefault\b|\bgenerated\b/i;
const NOT_VALID = /\bnot\s+valid\b/i;
const REVOKE = /^revoke\b(.*)$/is;
const REVOKE_ON = /\bon\s+(?:(table|function|procedure|routine|sequence)\s+)?(.+?)\s+(?:to|from)\s/i;
const REVOKE_ALL = /^(?:all\s|schema\s|database\s)/i;
const PAREN_TAIL = /\(.*$/s;

function clauses(actions: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let k = 0; k < actions.length; k++) {
    const c = actions[k] ?? '';
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

export interface LintHit {
  readonly rule: string;
  readonly line: number;
  readonly sql: string;
}

export interface LintOptions {
  readonly priorFunctions: ReadonlySet<string> | null;
  readonly allowMarker: string;
  readonly contractMarker: string;
  readonly reasonMin: number;
  readonly runnerSetsTimeouts: boolean;
}

interface MarkerMatchers {
  readonly contractRe: RegExp;
  readonly allowRe: RegExp;
  readonly safeRe: RegExp;
}

interface LintAnalysis {
  readonly hits: LintHit[];
  readonly definedFunctions: readonly string[];
  readonly replaceFunctions: readonly string[];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MATCHER_CACHE = new Map<string, MarkerMatchers>();

function markerMatchers(allowMarker: string, contractMarker: string): MarkerMatchers {
  const key = `${allowMarker}\0${contractMarker}`;
  const hit = MATCHER_CACHE.get(key);
  if (hit) return hit;
  if (MATCHER_CACHE.size >= 32) MATCHER_CACHE.clear();
  const marker = escapeRe(allowMarker.replace(/:$/, ''));
  const compiled: MarkerMatchers = {
    contractRe: new RegExp(`^\\s*--\\s*${escapeRe(contractMarker)}\\s*\\S`),
    allowRe: new RegExp(`^--\\s*${marker}:?\\s*allow\\s+([\\w-]+)\\s+(.+)$`, 'i'),
    safeRe: new RegExp(`^--\\s*${marker}:?\\s*safe-for-n-minus-1\\s+(.+)$`, 'i'),
  };
  MATCHER_CACHE.set(key, compiled);
  return compiled;
}

function lintMigrationCore(text: string, o: LintOptions, matchers: MarkerMatchers): LintAnalysis {
  const stmts = statements(text);
  const codes: string[] = [];
  const tables = new Set<string>();
  const functions = new Set<string>();
  const definedSet = new Set<string>();
  const replaceSet = new Set<string>();
  const columns = new Set<string>();
  const both = (set: Set<string>, name: string, suffix = ''): void => { set.add(norm(name) + suffix); set.add(bare(name) + suffix); };
  for (let idx = 0; idx < stmts.length; idx++) {
    const stmt = stmts[idx];
    if (!stmt) continue;
    const one = strings(stmt.sql).replace(/\s+/g, ' ');
    codes[idx] = one;
    const t = CREATE_OBJ.exec(one);
    if (t?.[1]) both(tables, t[1]);
    const f = FN.exec(one);
    if (f?.[2]) {
      const fnName = norm(f[2]);
      definedSet.add(fnName);
      if (f[1]) replaceSet.add(fnName);
      if (!f[1] || (o.priorFunctions && !o.priorFunctions.has(fnName))) functions.add(fnName);
    } else if (one.includes('$$') && /^create\b/i.test(one)) {
      const raw = FN.exec(stmt.sql.replace(/\s+/g, ' '));
      if (raw?.[2]) definedSet.add(norm(raw[2]));
    }
    const alter = ALTER.exec(one);
    if (alter?.[1] && alter[2]) for (const clause of clauses(alter[2])) {
      const add = ADD.exec(clause);
      if (add?.[1]) both(columns, alter[1], `.${norm(add[1])}`);
    }
  }
  const own = (name: string): boolean => tables.has(norm(name)) || tables.has(bare(name));
  const ownFn = (name: string): boolean => functions.has(norm(name));
  const ownCol = (table: string, col: string): boolean =>
    own(table) || columns.has(`${norm(table)}.${norm(col)}`) || columns.has(`${bare(table)}.${norm(col)}`);
  const nl = text.indexOf('\n');
  const firstLine = nl < 0 ? text : text.slice(0, nl);
  const contractFile = matchers.contractRe.test(firstLine);
  const allowed = (notes: readonly string[], rule: string): boolean => notes.some((n) => {
    const a = matchers.allowRe.exec(n);
    if (a && a[1] === rule && (a[2] ?? '').trim().length >= o.reasonMin) return true;
    const s = matchers.safeRe.exec(n);
    return Boolean(s && rule === 'n-minus-1' && (s[1] ?? '').trim().length >= o.reasonMin);
  });
  const out: LintHit[] = [];
  let locking: Statement | null = null;
  let lockingCode = '';
  for (let idx = 0; idx < stmts.length; idx++) {
    const s = stmts[idx];
    const code = codes[idx] ?? '';
    if (!s || TXN_CTRL.test(code)) continue;
    const hits = new Set<string>();
    const alter = ALTER.exec(code);
    let m: RegExpExecArray | null;
    if ((m = DROP_TABLE.exec(code)) && (m[1] ?? '').split(',').some((n) => !own(n.trim()))) hits.add('drop-table');
    if (alter?.[1] && alter[2] && !own(alter[1])) {
      const table = alter[1];
      for (const clause of clauses(alter[2])) {
        if ((m = DROP_COLUMN.exec(clause)) && !ownCol(table, m[1] ?? '')) hits.add('drop-column');
        if ((m = ALTER_TYPE.exec(clause)) && !ownCol(table, m[1] ?? '')) hits.add('alter-column-type');
        if ((m = SET_NOT_NULL.exec(clause)) && !ownCol(table, m[1] ?? '')) hits.add('set-not-null');
        if (RENAME_TO_OR_CONSTRAINT.test(clause)) hits.add('rename');
        else if ((m = RENAME_COL.exec(clause)) && !ownCol(table, m[1] ?? '')) hits.add('rename');
        const add = ADD.exec(clause);
        if (add && NOT_NULL.test(add[2] ?? '') && !DEFAULT_OR_GEN.test(add[2] ?? '')) hits.add('add-not-null-no-default');
        if (ADD_CONSTRAINT.test(clause) && !NOT_VALID.test(clause)) hits.add('constraint-not-valid');
      }
    }
    if ((m = RENAME_OTHER.exec(code)) && !own(m[1] ?? '') && !ownFn(m[1] ?? '')) hits.add('rename');
    if ((m = CREATE_INDEX.exec(code)) && !own(m[1] ?? '')) hits.add('index-not-concurrent');
    if ((m = REPLACE_FN.exec(code)) && !ownFn(m[1] ?? '')) hits.add('n-minus-1');
    if ((m = DROP_FN.exec(code)) && !ownFn(m[1] ?? '')) hits.add('n-minus-1');
    if ((m = POLICY.exec(code)) && !own(m[1] ?? '')) hits.add('n-minus-1');
    if ((m = REVOKE.exec(code)) && !revokesOnlyOwn(m[1] ?? '', own, ownFn)) hits.add('n-minus-1');
    const locks = (alter?.[1] && !own(alter[1])) || hits.has('index-not-concurrent') || hits.has('drop-table');
    if (locks && !locking) { locking = s; lockingCode = code; }
    for (const rule of hits) {
      if (contractFile && CONTRACT_RULES.has(rule)) continue;
      if (allowed(s.notes, rule)) continue;
      out.push({ rule, line: s.line, sql: code.slice(0, 160) });
    }
  }
  if (locking) {
    const hasLockTimeout = o.runnerSetsTimeouts || LOCK_TIMEOUT.test(text);
    const hasStatementTimeout = o.runnerSetsTimeouts || STATEMENT_TIMEOUT.test(text);
    const snippet = lockingCode.slice(0, 160);
    if (!hasLockTimeout && !allowed(locking.notes, 'missing-lock-timeout')) out.push({ rule: 'missing-lock-timeout', line: locking.line, sql: snippet });
    if (!hasStatementTimeout && !allowed(locking.notes, 'missing-statement-timeout')) out.push({ rule: 'missing-statement-timeout', line: locking.line, sql: snippet });
  }
  return {
    hits: out,
    definedFunctions: [...definedSet],
    replaceFunctions: [...replaceSet].toSorted(),
  };
}

/** The previous-release findings of one migration's text. */
export function lintMigration(text: string, o: LintOptions): LintHit[] {
  return lintMigrationCore(text, o, markerMatchers(o.allowMarker, o.contractMarker)).hits;
}

function revokesOnlyOwn(rest: string, own: (n: string) => boolean, ownFn: (n: string) => boolean): boolean {
  const m = REVOKE_ON.exec(`${rest} `);
  if (!m || REVOKE_ALL.test(m[2] ?? '')) return false;
  const kind = (m[1] ?? 'table').toLowerCase();
  return clauses(m[2] ?? '').every((n) => {
    const name = n.replace(PAREN_TAIL, '').trim();
    return ['function', 'procedure', 'routine'].includes(kind) ? ownFn(name) : own(name);
  });
}

/** Configured folders plus every discovered folder holding .sql files at or below a `migrations` directory. */
export function migrationDirs(listed: readonly string[], configured: readonly MigrationDir[], discover: boolean): MigrationDir[] {
  const out = new Map(configured.map((d) => [d.dir, d]));
  if (discover) {
    for (const p of listed) {
      if (!p.endsWith('.sql')) continue;
      const dir = posix.dirname(p);
      if (!dir.split('/').includes('migrations') || out.has(dir)) continue;
      const timestamp = NAME.timestamp.test(posix.basename(p));
      out.set(dir, { dir, numbering: timestamp ? 'timestamp' : 'sequence', pinnedDuplicates: [], allowGaps: false, runnerSetsTimeouts: false });
    }
  }
  return [...out.values()].toSorted((a, b) => (a.dir < b.dir ? -1 : 1));
}

/** One shipped file in the frozen ledger: its bytes and the previous-release hits it shipped with (`rule@line`). */
export interface LedgerEntry { readonly sha256: string; readonly hits: readonly string[] }
export type FrozenLedger = Readonly<Record<string, LedgerEntry>>;

const CACHE_VERSION = 1;
const MAX_CACHE_ENTRIES = 4096;
const MAX_VARIANTS_PER_ENTRY = 16;

interface CacheRecord {
  readonly d: readonly string[];
  readonly r: readonly string[];
  readonly h: Map<string, readonly LintHit[]>;
}

let cachedRuleVersion: string | null = null;
function ruleVersion(): string {
  if (cachedRuleVersion !== null) return cachedRuleVersion;
  try {
    cachedRuleVersion = sha256(readFileSync(import.meta.filename));
  } catch {
    cachedRuleVersion = String(CACHE_VERSION);
  }
  return cachedRuleVersion;
}

function cacheFilePath(env: Readonly<Record<string, string | undefined>>): string | null {
  if (env['SISO_GATES_NO_CACHE'] === '1' || env['SISO_DOCTOR_NO_CACHE'] === '1') return null;
  const baseDir = env['SISO_GATES_CACHE_DIR']
    || (env['SISO_CACHE_DIR'] ? join(env['SISO_CACHE_DIR'], 'gates') : '')
    || join(env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'siso/gates');
  return join(baseDir, `migrations-forward-v${CACHE_VERSION}.json`);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function asLintHits(v: unknown): LintHit[] | null {
  if (!Array.isArray(v)) return null;
  const out: LintHit[] = [];
  for (const item of v) {
    if (!isRecord(item) || typeof item['rule'] !== 'string' || typeof item['line'] !== 'number'
      || !Number.isFinite(item['line']) || typeof item['sql'] !== 'string') return null;
    out.push({ rule: item['rule'], line: item['line'], sql: item['sql'] });
  }
  return out;
}

function loadLintCache(file: string | null, version: string): { readonly entries: Map<string, CacheRecord>; dirty: boolean } {
  const entries = new Map<string, CacheRecord>();
  if (file === null || !existsSync(file)) return { entries, dirty: false };
  try {
    const raw = parseJson(readFileSync(file, 'utf8'));
    if (!isRecord(raw) || raw['v'] !== CACHE_VERSION || raw['ruleVersion'] !== version || !Array.isArray(raw['entries'])) {
      return { entries, dirty: true };
    }
    const list: readonly unknown[] = raw['entries'];
    let dirty = list.length > MAX_CACHE_ENTRIES;
    const start = Math.max(0, list.length - MAX_CACHE_ENTRIES);
    for (let idx = start; idx < list.length; idx++) {
      const pair = list[idx];
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !Array.isArray(pair[1]) || pair[1].length !== 3) {
        return { entries: new Map(), dirty: true };
      }
      const key = pair[0];
      const rec = pair[1];
      const d = rec[0];
      const r = rec[1];
      const hRaw = rec[2];
      if (!isStringArray(d) || !isStringArray(r) || !Array.isArray(hRaw) || hRaw.length > MAX_VARIANTS_PER_ENTRY) {
        return { entries: new Map(), dirty: true };
      }
      const h = new Map<string, readonly LintHit[]>();
      for (const variant of hRaw) {
        if (!Array.isArray(variant) || variant.length !== 2 || typeof variant[0] !== 'string') {
          return { entries: new Map(), dirty: true };
        }
        const hits = asLintHits(variant[1]);
        if (!hits) return { entries: new Map(), dirty: true };
        h.set(variant[0], hits);
      }
      entries.set(key, { d, r, h });
      if (entries.size > MAX_CACHE_ENTRIES) dirty = true;
    }
    return { entries, dirty };
  } catch {
    return { entries: new Map(), dirty: true };
  }
}

function saveLintCache(file: string, version: string, entries: ReadonlyMap<string, CacheRecord>): boolean {
  const packed: [string, [readonly string[], readonly string[], [string, readonly LintHit[]][]]][] = [];
  for (const [k, v] of entries) {
    packed.push([k, [v.d, v.r, [...v.h.entries()]]]);
  }
  const bounded = packed.length > MAX_CACHE_ENTRIES ? packed.slice(packed.length - MAX_CACHE_ENTRIES) : packed;
  try {
    writeFileWhole(file, JSON.stringify({ v: CACHE_VERSION, ruleVersion: version, entries: bounded }), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

interface LintCacheState {
  readonly file: string | null;
  readonly entries: Map<string, CacheRecord>;
  dirty: boolean;
}

function lintWithCache(
  text: string,
  cacheKey: string,
  prior: ReadonlySet<string>,
  opts: LintOptions,
  matchers: MarkerMatchers,
  cache: LintCacheState,
): { readonly hits: readonly LintHit[]; readonly definedFunctions: readonly string[] } {
  if (cache.file === null) {
    return lintMigrationCore(text, opts, matchers);
  }
  const rec = cache.entries.get(cacheKey);
  if (rec) {
    const pKey = priorKeyFor(rec.r, prior);
    const cachedHits = rec.h.get(pKey);
    if (cachedHits !== undefined) {
      if (cache.entries.size >= MAX_CACHE_ENTRIES) {
        cache.entries.delete(cacheKey);
        cache.entries.set(cacheKey, rec);
      }
      return { hits: cachedHits, definedFunctions: rec.d };
    }
    const res = lintMigrationCore(text, opts, matchers);
    if (rec.h.size >= MAX_VARIANTS_PER_ENTRY) {
      const oldestVariant = rec.h.keys().next();
      if (!oldestVariant.done) rec.h.delete(oldestVariant.value);
    }
    rec.h.set(pKey, res.hits);
    cache.dirty = true;
    return res;
  }
  const res = lintMigrationCore(text, opts, matchers);
  const pKey = priorKeyFor(res.replaceFunctions, prior);
  if (cache.entries.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.entries.keys().next();
    if (!oldest.done) cache.entries.delete(oldest.value);
  }
  cache.entries.set(cacheKey, {
    d: res.definedFunctions,
    r: res.replaceFunctions,
    h: new Map([[pKey, res.hits]]),
  });
  cache.dirty = true;
  return res;
}

function priorKeyFor(replaceFunctions: readonly string[], prior: ReadonlySet<string>): string {
  if (replaceFunctions.length === 0) return '';
  const matched: string[] = [];
  for (const fn of replaceFunctions) if (prior.has(fn)) matched.push(fn);
  return matched.length === 0 ? '[]' : JSON.stringify(matched);
}

/** The ledger for these files as they stand: every hit is recorded, so it is written once, when history is frozen. */
export function buildFrozenLedger(files: readonly { readonly path: string; readonly text: string }[], o: LintOptions): FrozenLedger {
  const out: Record<string, LedgerEntry> = {};
  for (const f of files.toSorted((a, b) => (a.path < b.path ? -1 : 1))) {
    out[f.path] = { sha256: sha256(f.text), hits: lintMigration(f.text, o).map((h) => `${h.rule}@${h.line}`) };
  }
  return out;
}

function readLedger(root: string, file: string | null): FrozenLedger | string {
  if (file === null) return {};
  const full = join(root, file);
  if (!existsSync(full)) return `the frozen ledger ${file} is missing`;
  let doc: unknown;
  try { doc = parseJson(readFileSync(full, 'utf8')); } catch (e) { return `the frozen ledger ${file} is not JSON: ${e instanceof Error ? e.message : String(e)}`; }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return `the frozen ledger ${file} is not an object`;
  const out: Record<string, LedgerEntry> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k.startsWith('$')) continue;
    if (typeof v !== 'object' || v === null || !('sha256' in v) || !('hits' in v) || typeof v.sha256 !== 'string' || !Array.isArray(v.hits)) return `the frozen ledger ${file}: entry ${k} needs sha256 and hits`;
    const hits: readonly unknown[] = v.hits;
    out[k] = { sha256: v.sha256, hits: hits.filter((h): h is string => typeof h === 'string') };
  }
  return out;
}

export const migrationsForward: Gate = {
  id: ID,
  see: SEE,
  run(ctx) {
    const find = finder(ID, SEE);
    const cfg = ctx.config.migrations;
    const findings: Finding[] = [];
    const dirs = migrationDirs(ctx.scan.listed, cfg.dirs, cfg.discover);
    const ledger = readLedger(ctx.root, cfg.frozenLedger);
    if (typeof ledger === 'string') {
      findings.push(find({ rule: 'migrations/frozen-ledger', file: cfg.frozenLedger ?? 'gates.config.json', line: 1, kind: 'safety', message: ledger,
        fix: 'Restore the ledger from git, or write it once with buildFrozenLedger when history is frozen.' }));
    }
    const pinnedLedger = typeof ledger === 'string' ? {} : ledger;
    const matchers = markerMatchers(cfg.allowMarker, cfg.contractMarker);
    const cacheFile = cacheFilePath(process.env);
    const version = cacheFile !== null ? ruleVersion() : '';
    const loaded = loadLintCache(cacheFile, version);
    const cache: LintCacheState = { file: cacheFile, entries: loaded.entries, dirty: loaded.dirty };
    const optPrefix = `${cfg.reasonMin}:${JSON.stringify([cfg.allowMarker, cfg.contractMarker])}`;
    let frozenFiles = 0;
    let scanned = 0;
    let pinnedSeen = 0;
    const perDir: Record<string, number> = {};
    for (const d of dirs) {
      const prefix = `${d.dir}/`;
      const files = ctx.scan.listed.filter((p) => p.startsWith(prefix) && p.endsWith('.sql') && !p.slice(prefix.length).includes('/'));
      perDir[d.dir] = files.length;
      const nameRe = NAME[d.numbering];
      const byNumber = new Map<string, string[]>();
      for (const file of files) {
        const m = nameRe.exec(file.slice(prefix.length));
        if (!m?.[1]) {
          findings.push(find({ rule: 'migrations/bad-name', file, line: 1, kind: 'safety', message: `name does not follow ${d.numbering} numbering`,
            fix: d.numbering === 'timestamp' ? 'Name it like 20260101120000_add_orders.sql.' : 'Name it like 0001_add_orders.sql, the next free number.' }));
          continue;
        }
        byNumber.set(m[1], [...(byNumber.get(m[1]) ?? []), file]);
      }
      const pinned = new Set(d.pinnedDuplicates);
      for (const [num, list] of byNumber) {
        if (list.length < 2) continue;
        if (pinned.has(num)) { pinnedSeen++; continue; }
        for (const file of list.slice(1)) {
          findings.push(find({ rule: 'migrations/duplicate-number', file, line: 1, kind: 'safety', message: `duplicate number ${num} (also ${list[0]})`,
            fix: 'Give the newer file a fresh number; never renumber one that has shipped (a shipped duplicate is pinned in config).' }));
        }
      }
      for (const num of pinned) {
        if ((byNumber.get(num)?.length ?? 0) < 2) {
          findings.push(find({ rule: 'migrations/stale-pin', file: d.dir, line: 1, kind: 'safety', severity: 'warn', message: `pinned duplicate ${num} is no longer duplicated`,
            fix: `Remove ${num} from pinnedDuplicates for ${d.dir}.` }));
        }
      }
      if (!d.allowGaps && d.numbering === 'sequence') {
        const nums = [...byNumber.keys()].map(Number).toSorted((a, b) => a - b);
        for (let k = 1; k < nums.length; k++) {
          const prev = nums[k - 1] ?? 0;
          const cur = nums[k] ?? 0;
          if (cur !== prev + 1) {
            const file = byNumber.get(String(cur).padStart(4, '0'))?.[0] ?? d.dir;
            findings.push(find({ rule: 'migrations/gap', file, line: 1, kind: 'safety', message: `numbering jumps from ${prev} to ${cur}`,
              fix: 'Use the next free number; never renumber a shipped file. A folder with known holes sets allowGaps.' }));
          }
        }
      }
      const prior = new Set<string>();
      const dirOptKey = `${d.runnerSetsTimeouts ? 1 : 0}:${optPrefix}`;
      for (const file of files) {
        const text = ctx.scan.byPath.get(file)?.text;
        if (text === undefined) continue;
        scanned++;
        const hash = sha256(text);
        const cacheKey = cache.file !== null ? `${dirOptKey}:${hash}` : '';
        const { hits, definedFunctions } = lintWithCache(
          text,
          cacheKey,
          prior,
          {
            priorFunctions: prior,
            allowMarker: cfg.allowMarker,
            contractMarker: cfg.contractMarker,
            reasonMin: cfg.reasonMin,
            runnerSetsTimeouts: d.runnerSetsTimeouts,
          },
          matchers,
          cache,
        );
        const entry = pinnedLedger[file];
        let quiet = new Set<string>();
        if (entry) {
          if (entry.sha256 === sha256(text)) { frozenFiles++; quiet = new Set(entry.hits); } else {
            findings.push(find({ rule: 'migrations/frozen-edited', file, line: 1, kind: 'safety', message: 'a shipped migration pinned in the frozen ledger was edited',
              fix: 'Never edit a shipped migration: restore it and write the change as a new file.' }));
          }
        }
        for (const h of hits) {
          if (quiet.has(`${h.rule}@${h.line}`)) continue;
          findings.push(find({ rule: `migrations/${h.rule}`, file, line: h.line, kind: 'safety', message: `${h.rule}: ${h.sql}`,
            fix: `${RULES[h.rule] ?? ''} Accept with \`-- ${cfg.allowMarker} allow ${h.rule} <reason>\` above the statement.` }));
        }
        for (const fn of definedFunctions) prior.add(fn);
      }
    }
    if (cache.file !== null && cache.dirty) saveLintCache(cache.file, version, cache.entries);
    return {
      findings,
      metrics: { dirs: dirs.length, migrations: Object.values(perDir).reduce((a, b) => a + b, 0), linted: scanned, pinnedDuplicatesSeen: pinnedSeen, frozenFiles },
    };
  },
};
