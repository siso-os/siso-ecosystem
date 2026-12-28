#!/usr/bin/env node
// sql-safety-gate: a repo's Postgres migrations through three walls, fail closed.
//   1. pgfence (MIT): lock modes, mass DELETE/UPDATE, TRUNCATE; risk above MEDIUM or SQL it could not parse is a finding.
//   2. squawk (Apache-2.0): lock and timeout rules; the style-only prefer-* rules are excluded.
//   3. the built-in protected-table guard: neither linter knows which table holds sign-ins. Squawk 2.75 passes
//      `DELETE FROM sessions; TRUNCATE auth_tokens; UPDATE users SET capability_epoch = ...` with 0 issues; this guard
//      fails it (the class of a migration that signs every user out).
// Both binaries are required whenever a .sql migration exists: a missing or broken one is exit 2, never a pass.
// pgfence runs with PGFENCE_TELEMETRY=0 and DO_NOT_TRACK=1: the gate makes no network call.
//   sql-safety-gate.ts --repo DIR [--migrations DIR] [--protect TABLE]... [--json]
// Migrations: --migrations DIR (must hold >= 1 .sql, else exit 2), or every .sql under a `migrations` or `migrate` dir.
// Exit: 0 clean, 1 findings, 2 usage, a required binary missing or broken, or a tool that checked nothing.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isRecord, parseJson } from '../contract/contract.api.ts'
import { resolveNativeBinary } from '../host/native-bin.api.ts'
import { assertAdditiveMigration } from './block-migrations.ts'
import { findOnPath, keptRun, upwards } from '../host/index.ts'

export interface SqlFinding {
  readonly tool: 'pgfence' | 'squawk' | 'guard'; readonly rule: string; readonly file: string; readonly line: number; readonly message: string
}
export interface SqlSafetyReport {
  readonly ok: boolean; readonly exit: 0 | 1 | 2; readonly filesChecked: number; readonly statements: number
  readonly findings: readonly SqlFinding[]; readonly problems: readonly string[]
  /** Findings the migration accepts by name, with a reason (`-- sql-safety: allow <tool>/<rule> <reason>`). */
  readonly allowed: readonly AllowedFinding[]
}
export interface AllowedFinding extends SqlFinding { readonly reason: string }

const ALLOW = /--\s*sql-safety:\s*allow\s+([a-z]+\/[\w-]+)[ \t]*(.*)$/
interface AllowMarker { readonly line: number; readonly rule: string; readonly reason: string }

/**
 * A migration may accept a finding the repo cannot avoid (an index in a runner that wraps each file in one transaction,
 * a function body pgfence cannot read) by naming it, with a reason: `-- sql-safety: allow <tool>/<rule> <reason>`,
 * on the statement's line or in the comment lines right above it; a file-level finding (line 0) takes a marker anywhere
 * in the file. An accepted finding is listed, never dropped. A marker with no reason accepts nothing and is a finding.
 */
export function applyAllowMarkers(findings: readonly SqlFinding[], sources: readonly { f: string; sql: string }[], repo: string):
  { kept: SqlFinding[]; allowed: AllowedFinding[] } {
  const byFile = new Map<string, { lines: string[]; markers: AllowMarker[] }>()
  const kept: SqlFinding[] = [], allowed: AllowedFinding[] = []
  for (const s of sources) {
    const lines = s.sql.split('\n')
    const markers: AllowMarker[] = []
    for (const [i, text] of lines.entries()) {
      const m = ALLOW.exec(text)
      if (m === null) continue
      const reason = (m[2] ?? '').trim()
      markers.push({ line: i + 1, rule: m[1] ?? '', reason })
      if (reason === '') kept.push({ tool: 'guard', rule: 'allow-without-reason', file: s.f, line: i + 1,
        message: `accepting ${m[1] ?? ''} needs a reason after the rule name` })
    }
    byFile.set(s.f, { lines, markers })
  }
  for (const f of findings) {
    const src = byFile.get(relative(repo, resolve(repo, f.file)))
    const name = `${f.tool}/${f.rule}`
    let marker: AllowMarker | undefined
    if (src !== undefined && f.line === 0) marker = src.markers.find((m) => m.rule === name && m.reason !== '')
    else if (src !== undefined) {
      const near = new Set([f.line])
      for (let l = f.line - 1; l >= 1 && /^\s*--/.test(src.lines[l - 1] ?? ''); l--) near.add(l)
      marker = src.markers.find((m) => near.has(m.line) && m.rule === name && m.reason !== '')
    }
    if (marker === undefined) kept.push(f)
    else allowed.push({ ...f, reason: marker.reason })
  }
  return { kept, allowed }
}
export interface SqlSafetyOptions {
  readonly engine?: 'auto' | 'native' | 'js'
  readonly nativeBinary?: string
  /** Only callers explicitly requesting the static guard may omit pgfence and squawk. */
  readonly staticOnly?: boolean
  readonly additive?: boolean
  readonly protectedTables?: readonly string[]
  readonly requireRls?: boolean
  readonly rlsExempt?: readonly string[]
  readonly repo: string; readonly migrations?: string; readonly from?: string; readonly protect?: readonly string[]; readonly env?: NodeJS.ProcessEnv
}

const SKIP = new Set(['.git', 'node_modules', '.out', 'scratch', '.siso', 'coverage', 'fixtures', 'dist', 'build'])
/** Squawk's style rules: noise on a safe additive migration, no lock or data-loss signal. */
export const SQUAWK_EXCLUDED = ['prefer-robust-stmts', 'prefer-bigint-over-int', 'prefer-bigint-over-smallint', 'prefer-identity',
  'prefer-text-field', 'prefer-timestamptz'] as const
const PGFENCE_BLOCKING = new Set(['HIGH', 'CRITICAL'])
/** Tables that hold sign-ins: bare names (schema stripped), plus every table in the `auth` schema. */
export const PROTECTED = /(?:^|_)(?:sessions?|session_tokens?|refresh_tokens?|auth_tokens?|access_tokens?|api_keys?|credentials?|identities|mfa_factors)$/
/** Columns whose bulk change invalidates every sign-in or grant at once. */
export const EPOCH_COLUMN = /^(?:\w*_)?(?:epoch|token_version|session_version|security_stamp)$/

/** Every .sql under the named dir, or under each `migrations` / `migrate` dir below the repo. Sorted, repo-relative. */
export function migrationFiles(repo: string, migrations?: string, from?: string): string[] {
  const out: string[] = []
  const walk = (dir: string, inside: boolean): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue
      const abs = join(dir, e.name)
      if (e.isDirectory()) walk(abs, inside || e.name === 'migrations' || e.name === 'migrate')
      else if (e.isFile() && inside && e.name.endsWith('.sql')) out.push(relative(repo, abs).split('\\').join('/'))
    }
  }
  if (migrations === undefined) walk(repo, false)
  else walk(isAbsolute(migrations) ? migrations : join(repo, migrations), true)
  const sorted = out.toSorted()
  return from ? sorted.filter((rel) => (rel.slice(rel.lastIndexOf('/') + 1)) >= from) : sorted
}

/** Statements with 1-based start lines: comments dropped, quoted and dollar-quoted bodies kept whole. */
export function splitSql(sql: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = []
  let cur = '', line = 1, start = 0, i = 0
  const flush = (): void => { if (cur.trim() !== '') out.push({ text: cur.trim().replace(/\s+/g, ' '), line: start }); cur = ''; start = 0 }
  while (i < sql.length) {
    const c = sql[i] ?? '', n = sql[i + 1] ?? ''
    if (c === '-' && n === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue }
    if (c === '/' && n === '*') {
      const e = sql.indexOf('*/', i + 2), end = e < 0 ? sql.length : e + 2
      line += countNl(sql.slice(i, end)); i = end; cur += ' '
      continue
    }
    if (start === 0 && !/\s/.test(c)) start = line
    const tag = c === '$' ? /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0] : undefined
    if (tag !== undefined || c === "'" || c === '"') {
      const q = tag ?? c, e = sql.indexOf(q, i + q.length), end = e < 0 ? sql.length : e + q.length
      cur += sql.slice(i, end); line += countNl(sql.slice(i, end)); i = end
      continue
    }
    if (c === ';') { flush(); i++; continue }
    if (c === '\n') line++
    cur += c
    i++
  }
  flush()
  return out
}
const countNl = (s: string): number => s.split('\n').length - 1

const bare = (name: string): string => name.replace(/"/g, '').toLowerCase()
const isProtected = (table: string, extra: ReadonlySet<string>): boolean => {
  const t = bare(table)
  const name = t.split('.').at(-1) ?? t
  return t.startsWith('auth.') || PROTECTED.test(name) || extra.has(t) || extra.has(name)
}
/** WHERE present and not a tautology, between `from` and the end of this (possibly nested) statement. */
const scoped = (text: string, from: number): boolean => {
  const rest = text.slice(from).split(';')[0] ?? ''
  const w = /\bWHERE\s+([\s\S]*)$/i.exec(rest)
  return w !== null && !/^\(?\s*(?:TRUE|NOT\s+FALSE|1\s*=\s*1|'1'\s*=\s*'1')\s*\)?\s*(?:$|OR\b|RETURNING\b)/i.test(w[1] ?? '')
}
const TABLE = String.raw`(?:ONLY\s+)?((?:"[^"]+"|[\w$]+)(?:\.(?:"[^"]+"|[\w$]+))?)`

/** The built-in guard: data loss and mass sign-out a lock linter does not see. A table created in the same file is exempt. */
export function guardMigration(sql: string, file: string, protect: readonly string[] = []): SqlFinding[] {
  const out: SqlFinding[] = []
  const extra = new Set(protect.map(bare))
  const created = new Set<string>()
  const f = (rule: string, line: number, message: string): void => { out.push({ tool: 'guard', rule, file, line, message }) }
  for (const stmt of splitSql(sql)) {
    const { line } = stmt, text = stmt.text.replace(/'(?:[^']|'')*'/g, "''") // a string literal is data, not a statement
    for (const m of text.matchAll(new RegExp(String.raw`\bCREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${TABLE}`, 'gi'))) {
      created.add(bare(m[1] ?? ''))
    }
    const fresh = (t: string): boolean => created.has(bare(t))
    // A privilege (GRANT/REVOKE ... TRUNCATE ON t) or a trigger event (BEFORE TRUNCATE ON t, ... OR TRUNCATE OR ...)
    // truncates nothing: ON and OR are reserved, so neither can be an unquoted table name.
    for (const m of text.matchAll(new RegExp(String.raw`\bTRUNCATE\s+(?!(?:ON|OR)\b)(?:TABLE\s+)?${TABLE}`, 'gi'))) {
      if (!fresh(m[1] ?? '')) f('truncate', line, `${m[1] ?? ''}: truncating deletes every row under an ACCESS EXCLUSIVE lock`)
    }
    for (const m of text.matchAll(new RegExp(String.raw`\bDROP\s+(TABLE|SCHEMA|DATABASE)\s+(?:IF\s+EXISTS\s+)?${TABLE}`, 'gi'))) {
      const what = (m[1] ?? '').toLowerCase()
      if (what === 'table' && fresh(m[2] ?? '')) continue
      f('drop-table', line, `${m[2] ?? ''}: dropping this ${what} destroys data no forward-only migration brings back`)
    }
    for (const m of text.matchAll(new RegExp(String.raw`\bDELETE\s+FROM\s+${TABLE}`, 'gi'))) {
      const t = m[1] ?? ''
      if (fresh(t) || !isProtected(t, extra) || scoped(text, m.index)) continue
      f('protected-delete', line, `${t}: a delete with no WHERE wipes every sign-in`)
    }
    const update = String.raw`\bUPDATE\s+${TABLE}\s+(?:AS\s+)?(?:\w+\s+)?SET\s+([\s\S]*?)(?=\bWHERE\b|\bFROM\b|\bRETURNING\b|;|$)`
    for (const m of text.matchAll(new RegExp(update, 'gi'))) {
      const t = m[1] ?? ''
      if (fresh(t) || scoped(text, m.index)) continue
      const cols = [...(m[2] ?? '').matchAll(/(?:^|,)\s*"?(\w+)"?\s*=/g)].map((c) => (c[1] ?? '').toLowerCase())
      const epoch = cols.find((c) => EPOCH_COLUMN.test(c))
      if (epoch !== undefined) f('epoch-bump', line, `${t}.${epoch}: a bump with no WHERE invalidates every session or grant at once`)
      else if (isProtected(t, extra)) f('protected-update', line, `${t}: an update with no WHERE rewrites every sign-in row`)
    }
    const rls = String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?${TABLE}\s+(?:DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY`
    for (const m of text.matchAll(new RegExp(rls, 'gi'))) {
      f('disable-rls', line, `${m[1] ?? ''}: switching row-level security off exposes every row to every role`)
    }
  }
  return out
}

interface ToolRun { readonly findings: SqlFinding[]; readonly problem: string | null }
const toolEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, PGFENCE_TELEMETRY: '0', DO_NOT_TRACK: '1' })
const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback)
const firstLine = (s: string): string => s.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''

/** pgfence's JSON report as findings; a file it did not analyse or a statement it could not parse is a problem. */
export function pgfenceFindings(stdout: string, files: readonly string[]): ToolRun {
  let raw: unknown
  try { raw = parseJson(stdout) } catch { return { findings: [], problem: `pgfence printed no JSON report: ${firstLine(stdout).slice(0, 160)}` } }
  if (!isRecord(raw) || !Array.isArray(raw['results'])) return { findings: [], problem: 'pgfence JSON has no results array' }
  const results = raw['results'].filter(isRecord)
  if (results.length !== files.length) return { findings: [], problem: `pgfence analysed ${results.length} of ${files.length} files` }
  const cov = isRecord(raw['coverage']) ? raw['coverage'] : {}
  const findings: SqlFinding[] = []
  for (const r of results) {
    const file = typeof r['filePath'] === 'string' ? r['filePath'] : '?'
    for (const c of Array.isArray(r['checks']) ? r['checks'].filter(isRecord) : []) {
      if (!PGFENCE_BLOCKING.has(str(c['risk'], ''))) continue
      const loc = isRecord(c['location']) ? c['location'] : {}
      findings.push({ tool: 'pgfence', rule: str(c['ruleId'], 'unknown'), file, line: typeof loc['startLine'] === 'number' ? loc['startLine'] : 0,
        message: `${str(c['risk'], '?')}: ${str(c['message'], '')}` })
    }
    for (const w of Array.isArray(r['extractionWarnings']) ? r['extractionWarnings'].filter(isRecord) : []) {
      findings.push({ tool: 'pgfence', rule: 'unanalysed-sql', file, line: 0, message: str(w['message'], 'pgfence could not analyse this file') })
    }
  }
  if (typeof cov['dynamicStatements'] === 'number' && cov['dynamicStatements'] > 0 && !findings.some((x) => x.rule === 'unanalysed-sql')) {
    const message = `${cov['dynamicStatements']} statement(s) pgfence could not analyse`
    findings.push({ tool: 'pgfence', rule: 'unanalysed-sql', file: '.', line: 0, message })
  }
  return { findings, problem: null }
}

/** squawk's `--reporter json` array as findings. */
export function squawkFindings(stdout: string): ToolRun {
  let raw: unknown
  const text = stdout.trim() === '' ? '[]' : stdout
  try { raw = parseJson(text) } catch { return { findings: [], problem: `squawk printed no JSON report: ${firstLine(stdout).slice(0, 160)}` } }
  if (!Array.isArray(raw)) return { findings: [], problem: 'squawk JSON is not an array' }
  return { problem: null, findings: raw.filter(isRecord).map((v) => ({ tool: 'squawk' as const, rule: str(v['rule_name'], 'unknown'),
    file: str(v['file'], '?'), line: typeof v['line'] === 'number' ? v['line'] + 1 : 0, message: str(v['message'], '') })) }
}

const tool = (name: string, envVar: string, env: NodeJS.ProcessEnv): string | null => {
  const o = env[envVar]
  return o !== undefined && o !== '' ? findOnPath(resolve(o)) : findOnPath(name, env['PATH'] ?? '')
}

// Follow top-level CREATE/ALTER statements across the same ordered files as the static guard.
function missingRls(sources: readonly { f: string; sql: string }[], exempt: readonly string[]): SqlFinding[] {
  const pending = new Map<string, SqlFinding>()
  const exemptions = new Set(exempt.map(bare))
  const create = new RegExp(String.raw`^CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${TABLE}`, 'i')
  const enable = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?${TABLE}\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY$`, 'i')
  const key = (name: string): string => name.includes('.') ? bare(name) : `public.${bare(name)}`
  for (const { f, sql } of sources) {
    for (const { text, line } of splitSql(sql)) {
      const table = create.exec(text)?.[1]
      if (table) {
        const name = key(table)
        if (exemptions.has(name) || exemptions.has(name.split('.').at(-1) ?? '')) continue
        pending.set(name, { tool: 'guard', file: f, line, rule: 'MISSING_RLS_ENABLE', message: `${name}: enable row-level security` })
      }
      const enabled = enable.exec(text)?.[1]
      if (enabled) pending.delete(key(enabled))
    }
  }
  return [...pending.values()]
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const names = (v: unknown): boolean => Array.isArray(v) && v.every(nonempty)
function validTable(t: unknown): boolean {
  return isRecord(t) && nonempty(t['schema']) && nonempty(t['table']) && names(t['columns']) && names(t['policies'])
    && typeof t['rls'] === 'boolean' && Array.isArray(t['constraints']) && t['constraints'].every((c: unknown) =>
      isRecord(c) && (c['name'] === null || nonempty(c['name'])) && nonempty(c['kind']) && typeof c['valid'] === 'boolean')
}
function nativeGuard(bin: string, o: SqlSafetyOptions, files: string[], protectedTables: readonly string[], env: NodeJS.ProcessEnv) {
  const args = [...(o.additive ? ['--additive'] : []), ...(o.requireRls ? ['--require-rls'] : []),
    ...protectedTables.flatMap((name) => ['--protected-tables', name]), ...(o.rlsExempt ?? []).flatMap((name) => ['--rls-exempt', name]), '--', ...files]
  const r = spawnSync(bin, args, { cwd: o.repo, encoding: 'utf8', env, timeout: 300_000, maxBuffer: 64 << 20 })
  if (r.error || (r.status !== 0 && r.status !== 1)) throw new Error(`siso-sqlcheck failed (${r.status ?? 'no exit code'})`)
  const paths = new Set(files)
  const finding = (v: unknown): v is SqlFinding => isRecord(v) && v['tool'] === 'guard' && nonempty(v['file']) && paths.has(v['file'])
    && nonempty(v['rule']) && nonempty(v['message']) && typeof v['line'] === 'number' && Number.isSafeInteger(v['line']) && v['line'] > 0
  const allowed = (v: unknown): v is AllowedFinding => finding(v) && 'reason' in v && nonempty(v.reason)
  let data: unknown
  try { data = parseJson(r.stdout) } catch { throw new Error('invalid siso-sqlcheck JSON') }
  if (!isRecord(data) || Object.keys(data).length !== 6 || data['files'] !== files.length || typeof data['statements'] !== 'number'
    || !Number.isSafeInteger(data['statements']) || data['statements'] <= 0 || !isRecord(data['catalog'])
    || !Array.isArray(data['catalog']['tables']) || !data['catalog']['tables'].every(validTable)
    || typeof data['elapsed_ms'] !== 'number' || !Number.isFinite(data['elapsed_ms']) || data['elapsed_ms'] < 0
    || !Array.isArray(data['findings']) || !data['findings'].every(finding) || !Array.isArray(data['allowed']) || !data['allowed'].every(allowed)
    || data['findings'].some((v: SqlFinding) => Object.keys(v).length !== 5) || data['allowed'].some((v: AllowedFinding) => Object.keys(v).length !== 6)
    || (data['findings'].length > 0) !== (r.status === 1)) throw new Error('invalid siso-sqlcheck report or exit code')
  return { findings: data['findings'], allowed: data['allowed'], statements: data['statements'] }
}

// In the full gate, retain the established marker names for protected operations and let Squawk
// own its index finding when both tools reported the same line. Static-only callers get the raw report.
function fullGateRule(f: SqlFinding): SqlFinding {
  if (f.rule !== 'PROTECTED_TABLE_MUTATION') return f
  const rule = f.message.endsWith(': unscoped delete on a protected table') ? 'protected-delete'
    : f.message.endsWith(': unscoped update on a protected table') ? 'protected-update'
      : f.message.endsWith(': truncating a protected table') ? 'truncate'
        : f.message.endsWith(': dropping a protected table') ? 'drop-table' : f.rule
  return { ...f, rule }
}

export function checkSqlSafety(o: SqlSafetyOptions): SqlSafetyReport {
  const env = o.env ?? process.env
  const repo = resolve(o.repo)
  const done = (findings: SqlFinding[], problems: string[], files: number, statements: number,
    allowed: AllowedFinding[] = []): SqlSafetyReport => {
    const exit = problems.length > 0 ? 2 : findings.length > 0 ? 1 : 0
    return { ok: exit === 0, exit, filesChecked: files, statements, findings, problems, allowed }
  }
  if (!existsSync(repo) || !statSync(repo).isDirectory()) return done([], [`--repo ${o.repo} is not a directory`], 0, 0)
  const dir = o.migrations === undefined ? undefined : resolve(repo, o.migrations)
  if (dir !== undefined && (!existsSync(dir) || !statSync(dir).isDirectory())) return done([], [`--migrations ${o.migrations ?? ''} is not a directory`], 0, 0)
  const files = migrationFiles(repo, dir, o.from)
  if (files.length === 0) return done([], dir === undefined ? [] : [`--migrations ${o.migrations ?? ''} holds no .sql file: nothing was checked`], 0, 0)
  const protect = [...(o.protect ?? []), ...(o.protectedTables ?? [])]
  let native: ReturnType<typeof nativeGuard> | null = null
  try {
    const bin = o.engine === 'js' ? null : resolveNativeBinary('siso-sqlcheck', { binary: o.nativeBinary, env })
    if (bin) native = nativeGuard(bin, o, files, protect, env)
    else if (o.engine === 'native') throw new Error('siso-sqlcheck unavailable')
  } catch (e) { return done([], [`siso-sqlcheck: ${e instanceof Error ? e.message : String(e)}`], 0, 0) }
  if (native && o.staticOnly) return done(native.findings, [], files.length, native.statements, native.allowed)
  const sources = files.map((f) => ({ f, sql: readFileSync(join(repo, f), 'utf8') }))
  const statements = native?.statements ?? sources.reduce((n, s) => n + splitSql(s.sql).length, 0)
  const findings: SqlFinding[] = native ? [] : sources.flatMap((s) => guardMigration(s.sql, s.f, protect))
  const problems: string[] = []
  if (statements === 0) problems.push(`${files.length} migration file(s) hold no SQL statement: nothing was checked`)
  if (!native && o.requireRls) findings.push(...missingRls(sources, o.rlsExempt ?? []))
  if (!native && o.additive) {
    for (const { f, sql } of sources) {
      try { assertAdditiveMigration(sql) } catch (e) {
        findings.push({ tool: 'guard', file: f, line: 0, rule: 'additive', message: e instanceof Error ? e.message : String(e) })
      }
    }
  }
  if (o.staticOnly) {
    const { kept, allowed } = applyAllowMarkers(findings, sources, repo)
    return done(kept, problems, files.length, statements, allowed)
  }
  const pgfence = tool('pgfence', 'PGFENCE', env), squawk = tool('squawk', 'SQUAWK', env)
  const missing = [pgfence === null ? 'pgfence is MISSING: npm install -g @flvmnt/pgfence@0.9.0 (or set PGFENCE)' : '',
    squawk === null ? 'squawk is MISSING: install squawk 2.x (npm install -g squawk-cli, or set SQUAWK)' : ''].filter((s) => s !== '')
  if (pgfence === null || squawk === null) return done([], missing, 0, 0)
  const settings = upwards(repo, ['.squawk.toml', '.pgfence.toml', '.pgfence.json'])
  const run = (bin: string, args: readonly string[]): { out: string; err: string; status: number | null } => {
    // Settings can name more files to read (a baseline, a plugin): with any of them there, the tools run each time.
    const kept = settings.some((p) => existsSync(p)) ? null
      : keptRun({ bin, args, cwd: repo, env, reads: [...settings, ...files.map((f) => join(repo, f))], hears: /^(?:PGFENCE|SQUAWK|NODE_|LANG$|LC_)/ })
    if (kept?.said) return { out: kept.said.stdout, err: kept.said.stderr, status: kept.said.status }
    const r = spawnSync(bin, args, { cwd: repo, env: toolEnv(env), encoding: 'utf8', maxBuffer: 64 << 20, timeout: 300_000 })
    if (!r.error && (r.status === 0 || r.status === 1) && r.stdout.trim() !== '') kept?.keep(r)
    return { out: r.stdout ?? '', err: `${r.error?.message ?? ''}${r.stderr ?? ''}`, status: r.status }
  }
  const pg = run(pgfence, ['analyze', '--output', 'json', '--format', 'sql', ...files])
  const exited = (name: string, r: { err: string; status: number | null }): ToolRun =>
    ({ findings: [], problem: `${name} exited ${r.status ?? 'by signal'}: ${firstLine(r.err)}` })
  const pgRun = pg.status === 0 || pg.status === 1 ? pgfenceFindings(pg.out, files) : exited('pgfence', pg)
  const sq = run(squawk, ['--reporter', 'json', ...SQUAWK_EXCLUDED.flatMap((r) => ['--exclude', r]), ...files])
  const sqRun = sq.status === 0 || sq.status === 1 ? squawkFindings(sq.out) : exited('squawk', sq)
  if (sq.status === 1 && sqRun.findings.length === 0 && sqRun.problem === null) problems.push(`squawk exited 1 with no finding: ${firstLine(sq.err)}`)
  for (const r of [pgRun, sqRun]) { findings.push(...r.findings); if (r.problem !== null) problems.push(r.problem) }
  if (native) {
    const indexLines = new Set(sqRun.findings.filter((f) => f.rule === 'require-concurrent-index-creation').map((f) => `${f.file}:${f.line}`))
    const guard = native.findings.filter((f) => f.rule !== 'INDEX_NOT_CONCURRENTLY' || !indexLines.has(`${f.file}:${f.line}`))
    findings.unshift(...guard.map(fullGateRule))
  }
  const { kept, allowed } = applyAllowMarkers(findings, sources, repo)
  return done(kept, problems, files.length, statements, [...(native?.allowed ?? []), ...allowed])
}

export interface CliIo { out(s: string): void; err(s: string): void }
const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
const USAGE = 'usage: sql-safety-gate.ts --repo DIR [--migrations DIR] [--from CUTOFF] [--protect TABLE]... [--json]'

export function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env): number {
  let repo: string | undefined, migrations: string | undefined, from: string | undefined, json = false
  const protect: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '', v = argv[i + 1]
    if (a === '--json') { json = true; continue }
    if ((a !== '--repo' && a !== '--migrations' && a !== '--from' && a !== '--protect') || v === undefined || v.startsWith('--')) { io.err(USAGE); return 2 }
    i++
    if (a === '--repo') repo = v
    else if (a === '--migrations') migrations = v
    else if (a === '--from') from = v
    else protect.push(v)
  }
  if (repo === undefined) { io.err(USAGE); return 2 }
  const r = checkSqlSafety({ repo, protect, env, ...(migrations === undefined ? {} : { migrations }), ...(from === undefined ? {} : { from }) })
  if (json) io.out(JSON.stringify(r, null, 2))
  else {
    for (const p of r.problems) io.err(`sql-safety-gate: ${p}`)
    for (const f of r.findings) io.out(`FAIL ${f.tool}/${f.rule} ${f.file}${f.line > 0 ? `:${f.line}` : ''}  ${f.message}`)
    for (const a of r.allowed) io.out(`ALLOW ${a.tool}/${a.rule} ${a.file}${a.line > 0 ? `:${a.line}` : ''}  ${a.reason}`)
    const head = `${r.filesChecked} migration file(s), ${r.statements} statement(s)`
    io.out(r.exit === 0 ? `PASS sql-safety-gate: ${head}${r.filesChecked === 0 ? ' (no SQL migrations here)' : ', pgfence + squawk + guard clean'}`
      : r.exit === 1 ? `FAIL sql-safety-gate: ${head}, ${r.findings.length} finding(s)` : 'FAIL sql-safety-gate: did not run (exit 2)')
  }
  return r.exit
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2))
