// Layer 4 · Schema, migrations, contracts & wire integrity (15 signals, part 1: the database side).
import { posix } from 'node:path';
import { byCount, byParts, byRatio, hitsIn, lineOf, na, scan } from '../kit/index.ts';
import type { Facts, Hit, Signal, SourceFile } from '../kit/index.ts';
import { MONEY_WORD, def } from './def.ts';

const MIGRATION_DIR = /(?:^|\/)migrations?\//;
const CREATE_TABLE = /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?/gi;
const CREATE_VIEW = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?/gi;

/** Receivers that carry an authenticated identity; `node.role`, `workerRole` and ARIA `role` are not among them. */
const AUTH_RECEIVER = String.raw`[\w$]*(?:[Uu]ser|[Aa]ctor|[Ss]ession|[Mm]ember|[Pp]rincipal|[Aa]ccount|[Aa]uth|[Jj]wt|[Cc]laims|[Vv]iewer|[Tt]oken)[\w$]*`;
const AUTH_ROLE_VALUE = '(?:admin|administrator|owner|staff|manager|superuser|super_?admin|moderator|operator|root|employee|member|guest)';
/**
 * A permission check made on a role name: `user.role === 'admin'`, `session.user.role !== "owner"`, `userRole === 'x'`,
 * `actor.roles.includes('staff')`, a bare `role === 'admin'` (auth-role values only), `isAdmin &&`, `['admin'].includes(`.
 * ARIA / DOM roles (`role === 'button'`, `'dialog'`, `'tab'`) and infra roles (`workerRole`, `node.role`) never match.
 */
const ROLE_BRANCH = new RegExp([
  String.raw`\b${AUTH_RECEIVER}(?:\??\.[\w$]+)*?\??\.role(?:Name)?\s*[!=]==?\s*['"][\w-]+['"]`,
  String.raw`\b${AUTH_RECEIVER}(?:\??\.[\w$]+)*?\??\.roles\??\.includes\s*\(\s*['"][\w-]+['"]`,
  String.raw`\b[\w$]*(?:[Uu]ser|[Aa]ctor|[Ss]ession|[Mm]ember|[Aa]uth|[Aa]ccount|[Pp]rincipal)Role\s*[!=]==?\s*['"][\w-]+['"]`,
  String.raw`\b(?:role|roleName)\s*[!=]==?\s*['"]${AUTH_ROLE_VALUE}['"]`,
  String.raw`\bis(?:Admin|Owner|Staff|SuperUser|Manager)\b\s*(?:\)|&&|\|\||\?)`,
  String.raw`\[\s*['"](?:admin|owner|staff|manager)['"][^\]]*\]\s*\.includes\s*\(`,
].join('|'), 'g');

function migrationIssues(f: Facts): { readonly dirs: number; readonly bad: Hit[] } {
  const byDir = new Map<string, SourceFile[]>();
  for (const s of f.sql) if (MIGRATION_DIR.test(s.rel)) byDir.set(posix.dirname(s.rel), [...(byDir.get(posix.dirname(s.rel)) ?? []), s]);
  const bad: Hit[] = [];
  for (const files of byDir.values()) {
    const nums = files.map((s) => ({ s, n: /^(\d+)/.exec(s.base) })).filter((x) => x.n !== null).map((x) => ({ s: x.s, n: Number(x.n?.[1] ?? 0) }));
    const seen = new Set<number>();
    for (const x of nums.toSorted((a, b) => a.n - b.n)) {
      if (seen.has(x.n)) bad.push({ file: x.s.rel, line: 1 });
      seen.add(x.n);
    }
    const sorted = [...seen].toSorted((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1] ?? 0;
      const cur = sorted[i] ?? 0;
      if (cur - prev > 1) bad.push({ file: posix.dirname(files[0]?.rel ?? ''), line: prev + 1 });
    }
    for (const s of files) if (!/^\d+/.test(s.base)) bad.push({ file: s.rel, line: 1 });
  }
  return { dirs: byDir.size, bad };
}

function createdTables(f: Facts): Set<string> {
  const out = new Set<string>();
  for (const s of f.sql) for (const m of s.text.matchAll(CREATE_TABLE)) out.add((m[1] ?? '').toLowerCase());
  for (const s of f.sql) for (const m of s.text.matchAll(CREATE_VIEW)) out.add((m[1] ?? '').toLowerCase());
  return out;
}

function tableRefs(f: Facts): { readonly name: string; readonly hit: Hit }[] {
  const out: { readonly name: string; readonly hit: Hit }[] = [];
  const kw = new Set(['select', 'set', 'values', 'where', 'lateral', 'unnest', 'jsonb_to_recordset', 'generate_series', 'only', 'json_to_recordset',
    'jsonb_array_elements']);
  for (const x of f.prod) {
    const text = x.noComments;
    const ctes = new Set([...text.matchAll(/\b(?:WITH(?:\s+RECURSIVE)?|,)\s*(\w+)\s+AS\s*\(/g)].map((m) => (m[1] ?? '').toLowerCase()));
    for (const m of text.matchAll(/\b(?:FROM|JOIN|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"?\w+"?\.)?"?([a-z_][a-z0-9_]*)"?/g)) {
      const name = (m[1] ?? '').toLowerCase();
      if (!kw.has(name) && !ctes.has(name) && x.code.charAt(m.index) === ' ') out.push({ name, hit: { file: x.rel, line: lineOf(x, m.index) } });
    }
  }
  return out;
}

export const LAYER4A: readonly Signal[] = [
  def(4, 1, 'migration-numbering', 'Forward-only migration numbering (no gaps, duplicates or unnumbered files)', '0 issues',
    'Renumber the new migration to the next free number; never edit or reuse a shipped one.', (f) => {
      const r = migrationIssues(f);
      return r.dirs === 0 ? na('no migrations folder') : byCount(r.bad, 5, 'numbering issues');
    }),
  def(4, 2, 'orphan-sql', 'Migration-shaped .sql files outside a migrations folder', '0',
    'Move the file into the registered migrations folder, or delete it.', (f) => {
      if (f.sql.length === 0) return na('no SQL');
      return byCount(f.sql.filter((s) => !MIGRATION_DIR.test(s.rel) && /^\d+[_-]/.test(s.base)).map((s) => ({ file: s.rel, line: 1 })), 3, 'orphan migrations');
    }),
  def(4, 3, 'sql-code-alignment', 'Tables named in code exist in migrations', '100%',
    'Add the migration that creates the table, or fix the name in the query.', (f) => {
      const tables = createdTables(f);
      if (tables.size === 0) return na('no CREATE TABLE in SQL');
      const refs = tableRefs(f);
      const bad = refs.filter((r) => !tables.has(r.name));
      return byRatio(refs.length - bad.length, refs.length, 'table references resolve', bad.map((r) => r.hit));
    }),
  def(4, 4, 'non-superuser-roles', 'No SUPERUSER / BYPASSRLS roles', '0',
    'Grant the app role exactly the table privileges it needs; never SUPERUSER or BYPASSRLS.', (f) => {
      if (f.sql.length === 0) return na('no SQL');
      return byCount([...f.sql.flatMap((s) => hitsIn(s, /\b(?:CREATE|ALTER)\s+(?:ROLE|USER)\b[^;]*\b(?:SUPERUSER|BYPASSRLS)\b/gi, 'text')), ...scan(f.prod,
        /\bALTER\s+(?:ROLE|USER)\b[^`'"]*\b(?:SUPERUSER|BYPASSRLS)\b/gi, 'noComments')], 1, 'privileged roles');
    }),
  def(4, 5, 'capability-not-role', 'Branches on role names instead of capabilities', '0',
    'Check a capability (can(user, "refund.issue")), never a role name.', (f) =>
      byCount(scan(f.prod, ROLE_BRANCH, 'noComments'), 5, 'role-name branches')),
  def(4, 6, 'idempotency-key', 'Idempotency-Key enforced on writes (middleware + test)', 'both',
    'Require an Idempotency-Key header on every POST/PUT/PATCH and store the first response per key.', (f) => {
      if (scan(f.prod, /\.(?:post|put|patch)\s*\(\s*['"`]\/|method\s*===?\s*['"](?:POST|PUT|PATCH)['"]/g,
        'noComments').length === 0) return na('no HTTP write routes');
      return byParts([f.prod.some((x) => /idempotency[-_]?key/i.test(x.noComments)), f.tests.some((x) => /idempotency[-_]?key/i.test(x.noComments))],
        'idempotency checks');
    }),
  def(4, 7, 'integer-money-columns', 'Money columns typed as integer minor units', '100%',
    'Store money as BIGINT minor units (amount_minor), never float/double/numeric/money.', (f) => {
      const types = '(bigint|integer|int|int4|int8|smallint|float|float4|float8|double precision|real|numeric|decimal|money)';
      const col = new RegExp(`\\b(\\w*${MONEY_WORD}\\w*)\\s+${types}\\b`, 'gi');
      const good: Hit[] = [];
      const bad: Hit[] = [];
      for (const s of f.sql) for (const m of s.text.matchAll(col)) ((/^(?:bigint|integer|int|int4|int8|smallint)$/i.test(m[2] ?? '')) ? good :
        bad).push({ file: s.rel, line: lineOf(s, m.index) });
      return byRatio(good.length, good.length + bad.length, 'money columns integer', bad);
    }),
];
