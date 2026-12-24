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
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseJson } from '../../contract/contract.api.ts';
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

let last: { readonly text: string; readonly out: readonly Statement[] } | null = null; // a migration's text is asked about twice in a row
/** Statements of a SQL text, with comments, strings and dollar-quoted bodies kept whole (Acme sql-lint's splitter). */
export function statements(text: string): readonly Statement[] {
  if (last?.text !== text) last = { text, out: split(text) };
  return last.out;
}
function split(text: string): Statement[] {
  const out: Statement[] = [];
  const lines = text.split('\n');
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
    const body = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!body) return;
    const lead = sql.length - sql.replace(/^(?:\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, '').length;
    const first = startLine + newlines(start, start + lead);
    const notes: string[] = [];
    for (let l = first - 2; l >= 0 && /^\s*--/.test(lines[l] ?? ''); l--) notes.unshift((lines[l] ?? '').trim());
    out.push({ sql: body, line: first, notes });
  };
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '\n') { line++; i++; continue; }
    if (c === '-' && n === '-') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') {
      const e = text.indexOf('*/', i + 2);
      const to = e < 0 ? text.length : e + 2;
      line += newlines(i, to);
      i = to;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === c && text[j + 1] === c) { j += 2; continue; }
        if (text[j] === c) break;
        j++;
      }
      line += newlines(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i, i + 64));
      if (tag) {
        const e = text.indexOf(tag[0], i + tag[0].length);
        const to = e < 0 ? text.length : e + tag[0].length;
        line += newlines(i, to);
        i = to;
        continue;
      }
    }
    if (c === ';') { flush(i); start = i + 1; startLine = line; i++; continue; }
    i++;
  }
  flush(text.length);
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?`;
const norm = (name: string): string => name.replace(/"/g, '').replace(/\s+/g, '').toLowerCase();
const bare = (name: string): string => norm(name).split('.').pop() ?? '';
/** SQL single-quoted literals emptied, and $$ bodies emptied: what a string says is data, never a statement. */
const strings = (sql: string): string => sql.replace(/(?:\b[eE])?'(?:[^'\\]|''|\\.)*'/g, "''").replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$');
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

function clauses(actions: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of actions) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/** Every function or procedure a migration text defines, schema-qualified. */
function functionsIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const s of statements(text)) {
    const m = FN.exec(s.sql.replace(/\s+/g, ' '));
    if (m?.[2]) out.add(norm(m[2]));
  }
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

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The previous-release findings of one migration's text. */
export function lintMigration(text: string, o: LintOptions): LintHit[] {
  const stmts = statements(text);
  const tables = new Set<string>();
  const functions = new Set<string>();
  const columns = new Set<string>();
  const both = (set: Set<string>, name: string, suffix = ''): void => { set.add(norm(name) + suffix); set.add(bare(name) + suffix); };
  for (const { sql } of stmts) {
    const one = strings(sql).replace(/\s+/g, ' ');
    const t = CREATE_OBJ.exec(one);
    if (t?.[1]) both(tables, t[1]);
    const f = FN.exec(one);
    if (f?.[2] && (!f[1] || (o.priorFunctions && !o.priorFunctions.has(norm(f[2]))))) functions.add(norm(f[2]));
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
  const contractFile = new RegExp(`^\\s*--\\s*${escapeRe(o.contractMarker)}\\s*\\S`).test(text.split('\n')[0] ?? '');
  const marker = escapeRe(o.allowMarker.replace(/:$/, ''));
  const allowRe = new RegExp(`^--\\s*${marker}:?\\s*allow\\s+([\\w-]+)\\s+(.+)$`, 'i');
  const safeRe = new RegExp(`^--\\s*${marker}:?\\s*safe-for-n-minus-1\\s+(.+)$`, 'i');
  const allowed = (notes: readonly string[], rule: string): boolean => notes.some((n) => {
    const a = allowRe.exec(n);
    if (a && a[1] === rule && (a[2] ?? '').trim().length >= o.reasonMin) return true;
    const s = safeRe.exec(n);
    return Boolean(s && rule === 'n-minus-1' && (s[1] ?? '').trim().length >= o.reasonMin);
  });
  const hasLockTimeout = o.runnerSetsTimeouts || LOCK_TIMEOUT.test(text);
  const hasStatementTimeout = o.runnerSetsTimeouts || STATEMENT_TIMEOUT.test(text);
  const out: LintHit[] = [];
  let locking: Statement | null = null;
  for (const s of stmts) {
    const code = strings(s.sql).replace(/\s+/g, ' ');
    if (/^(?:begin|commit|start transaction|end)$/i.test(code)) continue;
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
        if (/^\s*rename\s+(?:to|constraint)\b/i.test(clause)) hits.add('rename');
        else if ((m = RENAME_COL.exec(clause)) && !ownCol(table, m[1] ?? '')) hits.add('rename');
        const add = ADD.exec(clause);
        if (add && /\bnot\s+null\b/i.test(add[2] ?? '') && !/\bdefault\b|\bgenerated\b/i.test(add[2] ?? '')) hits.add('add-not-null-no-default');
        if (ADD_CONSTRAINT.test(clause) && !/\bnot\s+valid\b/i.test(clause)) hits.add('constraint-not-valid');
      }
    }
    if ((m = RENAME_OTHER.exec(code)) && !own(m[1] ?? '') && !ownFn(m[1] ?? '')) hits.add('rename');
    if ((m = CREATE_INDEX.exec(code)) && !own(m[1] ?? '')) hits.add('index-not-concurrent');
    if ((m = REPLACE_FN.exec(code)) && !ownFn(m[1] ?? '')) hits.add('n-minus-1');
    if ((m = DROP_FN.exec(code)) && !ownFn(m[1] ?? '')) hits.add('n-minus-1');
    if ((m = POLICY.exec(code)) && !own(m[1] ?? '')) hits.add('n-minus-1');
    if ((m = /^revoke\b(.*)$/is.exec(code)) && !revokesOnlyOwn(m[1] ?? '', own, ownFn)) hits.add('n-minus-1');
    const locks = (alter?.[1] && !own(alter[1])) || hits.has('index-not-concurrent') || hits.has('drop-table');
    if (locks && !locking) locking = s;
    for (const rule of hits) {
      if (contractFile && CONTRACT_RULES.has(rule)) continue;
      if (allowed(s.notes, rule)) continue;
      out.push({ rule, line: s.line, sql: code.slice(0, 160) });
    }
  }
  if (locking) {
    if (!hasLockTimeout && !allowed(locking.notes, 'missing-lock-timeout')) out.push({ rule: 'missing-lock-timeout', line: locking.line, sql: strings(locking.sql).replace(/\s+/g, ' ').slice(0, 160) });
    if (!hasStatementTimeout && !allowed(locking.notes, 'missing-statement-timeout')) out.push({ rule: 'missing-statement-timeout', line: locking.line, sql: strings(locking.sql).replace(/\s+/g, ' ').slice(0, 160) });
  }
  return out;
}

function revokesOnlyOwn(rest: string, own: (n: string) => boolean, ownFn: (n: string) => boolean): boolean {
  const m = /\bon\s+(?:(table|function|procedure|routine|sequence)\s+)?(.+?)\s+(?:to|from)\s/i.exec(`${rest} `);
  if (!m || /^(?:all\s|schema\s|database\s)/i.test(m[2] ?? '')) return false;
  const kind = (m[1] ?? 'table').toLowerCase();
  return clauses(m[2] ?? '').every((n) => {
    const name = n.replace(/\(.*$/s, '').trim();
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

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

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
      for (const file of files) {
        const text = ctx.scan.byPath.get(file)?.text;
        if (text === undefined) continue;
        scanned++;
        const hits = lintMigration(text, {
          priorFunctions: prior,
          allowMarker: cfg.allowMarker,
          contractMarker: cfg.contractMarker,
          reasonMin: cfg.reasonMin,
          runnerSetsTimeouts: d.runnerSetsTimeouts,
        });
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
        for (const fn of functionsIn(text)) prior.add(fn);
      }
    }
    return {
      findings,
      metrics: { dirs: dirs.length, migrations: Object.values(perDir).reduce((a, b) => a + b, 0), linted: scanned, pinnedDuplicatesSeen: pinnedSeen, frozenFiles },
    };
  },
};
