// sql-prepare-check: every static SQL string passed to `.query()` is checked against the real schema without running it
// (Frontier-2, unlocks 1 and 2; ported from the 90-line bench/sqlcheck.cjs). Postgres parses, resolves and types each
// statement with `PREPARE`, so a missing table, column, function or a wrong type fails by file:line with Postgres's own
// SQLSTATE. Measured on Acme's apps/box: 798 queries in about 1.5 s; after one RENAME COLUMN, 44 call sites failed.
// Rollback safety is the same check pointed at the PREVIOUS release's code and the NEW schema: if every old query still
// prepares, rolling the code back after migrating does not break at the SQL surface (measured: 683 of 683 old queries
// passed on the new schema in 0.19 s, while the reverse failed 81, so the check discriminates).
// Role pass: PREPARE ignores grants, so a revoked grant passes it. With `role`, each statement instead runs as
// `SET ROLE <role>; EXPLAIN (GENERIC_PLAN) <sql>` (PG16+): still never executed, but permission-checked like the app.
// Strings come from the one shared lexer (packages/scan), so SQL inside comments or other strings is never read.
// Gaps, stated: template strings with `${}` and non-literal arguments are counted, not checked; function bodies and
// nullability are not checked. Talks to Postgres through any `Conn` (psql pipe), so there is no `pg` dependency.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lexJs } from '../scan/index.ts'
import { lineAt, lineStarts, walk } from '../scan/scan.api.ts'
import type { Conn } from './pg-rollback-harness.ts'

export interface SqlSite { readonly file: string; readonly line: number; readonly sql: string }
export interface Extracted {
  readonly sites: SqlSite[]
  /** `${}` templates and non-literal arguments: counted so the unchecked share is visible, never silently dropped. */
  readonly dynamic: number; readonly nonLiteral: number; readonly utility: number; readonly notSql: number
}

const SQLISH = /^\s*(?:--[^\n]*\n\s*)*(?:select|insert|update|delete|with|merge|values|call|begin|commit|rollback|set|reset|listen|unlisten|notify|lock|create|alter|drop|grant|revoke|truncate|savepoint|release|do|copy|vacuum|analyze|explain|show|start|end|prepare|deallocate|refresh)\b/i
const PREPARABLE = /^\s*(?:--[^\n]*\n\s*)*(?:select|insert|update|delete|with|merge|values)\b/i
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', f: '\f', v: '\v' }
const unescape = (s: string): string => s.replace(/\\(?:\r?\n|(.))/g, (_m, c: string | undefined) => (c === undefined ? '' : ESCAPES[c] ?? c))

/** The `.query(<first argument>)` call sites of one TypeScript file. */
export function extractFrom(file: string, text: string): Extracted {
  const { code } = lexJs(text, file.endsWith('x'))
  const starts = lineStarts(text)
  const sites: SqlSite[] = []
  let dynamic = 0, nonLiteral = 0, utility = 0, notSql = 0
  for (const m of code.matchAll(/\.query\s*(?:<[^()]*>)?\(\s*/g)) {
    const open = (m.index ?? 0) + m[0].length
    const q = code[open]
    if (q !== "'" && q !== '"' && q !== '`') { nonLiteral++; continue }
    const close = code.indexOf(q, open + 1)
    if (close < 0) { nonLiteral++; continue }
    if (q === '`' && code.slice(open + 1, close).includes('${')) { dynamic++; continue }
    const after = code.slice(close + 1).trimStart()[0]
    if (after !== ',' && after !== ')') { dynamic++; continue } // 'a' + b: a concatenation is not a literal
    const sql = unescape(text.slice(open + 1, close))
    if (!SQLISH.test(sql)) notSql++
    else if (!PREPARABLE.test(sql)) utility++
    else sites.push({ file, line: lineAt(starts, open), sql })
  }
  return { sites, dynamic, nonLiteral, utility, notSql }
}

/** Every non-test TypeScript file under root/sub (the shared walker: .gitignore honoured, node_modules skipped). */
export function extractQueries(root: string, sub = '.'): Extracted {
  const files = walk(join(root, sub), { exclude: ['**/fixtures/**', '**/test/**', '**/tests/**'] })
    .filter((f) => /\.(?:ts|tsx|mts)$/.test(f) && !/\.(?:test|spec)\.|\.d\.ts$/.test(f))
  const all = files.map((f) => extractFrom(sub === '.' ? f : `${sub}/${f}`, readFileSync(join(root, sub, f), 'utf8')))
  return {
    sites: all.flatMap((x) => x.sites),
    dynamic: all.reduce((n, x) => n + x.dynamic, 0), nonLiteral: all.reduce((n, x) => n + x.nonLiteral, 0),
    utility: all.reduce((n, x) => n + x.utility, 0), notSql: all.reduce((n, x) => n + x.notSql, 0),
  }
}

export interface Failure { readonly at: string; readonly code: string; readonly error: string }
export interface CheckReport { readonly checked: number; readonly ok: number; readonly failed: readonly Failure[]; readonly role: string | null }

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/

/** Postgres's SQLSTATE from a psql error (VERBOSITY verbose prints `ERROR:  42703: ...`), or 'unknown'. */
export function sqlstate(message: string): { code: string; error: string } {
  const m = /ERROR:\s+(?:([0-9A-Z]{5}):\s*)?(.*)/.exec(message)
  return { code: m?.[1] ?? 'unknown', error: (m?.[2] ?? message).trim() }
}

/**
 * Checks each site against the schema `conn` is connected to. Nothing is executed: PREPARE (then DEALLOCATE) as the
 * session user, or EXPLAIN (GENERIC_PLAN) under SET ROLE when a role is given. Sequential by design: one connection.
 */
export async function checkQueries(conn: Conn, sites: readonly SqlSite[], opts: { role?: string } = {}): Promise<CheckReport> {
  const role = opts.role ?? null
  if (role !== null && !ROLE.test(role)) throw new Error(`sql-prepare-check: "${role}" is not a plain role name`)
  const failed: Failure[] = []
  if (role !== null) await conn.exec(`SET ROLE ${role}`)
  try {
    await sites.reduce(async (prev, s) => {
      await prev
      const body = s.sql.trim().replace(/;+\s*$/, '')
      try {
        if (role === null) { await conn.exec(`PREPARE siso_chk AS ${body}`); await conn.exec('DEALLOCATE siso_chk') }
        else await conn.exec(`EXPLAIN (GENERIC_PLAN) ${body}`)
      } catch (e) {
        failed.push({ at: `${s.file}:${s.line}`, ...sqlstate(e instanceof Error ? e.message : String(e)) })
        if (role === null) await conn.exec('DEALLOCATE ALL')
      }
    }, Promise.resolve())
  } finally { if (role !== null) await conn.exec('RESET ROLE') }
  return { checked: sites.length, ok: sites.length - failed.length, failed, role }
}

export interface RollbackVerdict { readonly safe: boolean; readonly report: CheckReport }

/** The previous release's queries against the NEW schema: safe only when every one still prepares (and, with a role, is permitted). */
export async function rollbackSafe(newSchema: Conn, previousRelease: readonly SqlSite[], opts: { role?: string } = {}): Promise<RollbackVerdict> {
  const report = await checkQueries(newSchema, previousRelease, opts)
  return { safe: report.failed.length === 0, report }
}
