// Build with cargo build --release --manifest-path crates/siso-sqlcheck/Cargo.toml.
// Supply binary or SISO_SQLCHECK for a target-specific build. Paths are checked in input order.
import { spawnSync } from 'node:child_process'
import { isRecord, parseJson } from '../contract/contract.api.ts'
import type { AllowedFinding, SqlFinding } from './sql-safety-gate.ts'

export interface NativeSqlOptions {
  readonly files: readonly string[]
  readonly binary?: string
  readonly cwd?: string
  readonly additive?: boolean
  readonly protectedTables?: readonly string[]
  readonly requireRls?: boolean
  readonly rlsExempt?: readonly string[]
}

export interface NativeTable {
  readonly schema: string
  readonly table: string
  readonly columns: readonly string[]
  readonly constraints: readonly { readonly name: string | null; readonly kind: string; readonly valid: boolean }[]
  readonly policies: readonly string[]
  readonly rls: boolean
}

export interface NativeSqlReport {
  readonly files: number
  readonly statements: number
  readonly catalog: { readonly tables: readonly NativeTable[] }
  readonly findings: readonly SqlFinding[]
  readonly allowed: readonly AllowedFinding[]
  readonly elapsed_ms: number
}

const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s: unknown) => typeof s === 'string')
const positive = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const table = (v: unknown): boolean => isRecord(v) && typeof v['schema'] === 'string' && typeof v['table'] === 'string' &&
  strings(v['columns']) && strings(v['policies']) && typeof v['rls'] === 'boolean' && Array.isArray(v['constraints']) &&
  v['constraints'].every((c: unknown) => isRecord(c) && (typeof c['name'] === 'string' || c['name'] === null) &&
    typeof c['kind'] === 'string' && typeof c['valid'] === 'boolean')
const finding = (v: unknown): v is SqlFinding => isRecord(v) && v['tool'] === 'guard' && typeof v['file'] === 'string' &&
  positive(v['line']) && typeof v['message'] === 'string' && typeof v['rule'] === 'string'
const report = (v: unknown): v is NativeSqlReport => isRecord(v) && positive(v['files']) && positive(v['statements']) &&
  isRecord(v['catalog']) && Array.isArray(v['catalog']['tables']) && v['catalog']['tables'].every(table) &&
  Array.isArray(v['findings']) && v['findings'].every(finding) && Array.isArray(v['allowed']) &&
  v['allowed'].every((a: unknown) => isRecord(a) && typeof a['reason'] === 'string' && a['reason'].trim() !== '' && finding(a)) &&
  typeof v['elapsed_ms'] === 'number' && Number.isFinite(v['elapsed_ms']) && v['elapsed_ms'] >= 0

/** Findings are data. Usage, I/O, parse errors and malformed responses throw and cannot pass a check. */
export function checkSqlNative(o: NativeSqlOptions): NativeSqlReport {
  const args: string[] = []
  if (o.additive) args.push('--additive')
  if (o.requireRls) args.push('--require-rls')
  for (const name of o.protectedTables ?? []) args.push('--protected-tables', name)
  for (const name of o.rlsExempt ?? []) args.push('--rls-exempt', name)
  const binary = o.binary ?? process.env['SISO_SQLCHECK'] ?? 'siso-sqlcheck'
  const result = spawnSync(binary, [...args, '--', ...o.files], {
    cwd: o.cwd, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000, env: { ...process.env, TZ: 'UTC' },
  })
  if (result.error) throw result.error
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(result.stderr.trim() || `siso-sqlcheck failed (${result.signal ?? result.status})`)
  }
  const data: unknown = parseJson(result.stdout)
  if (!report(data) || (data.findings.length > 0) !== (result.status === 1)) throw new Error('siso-sqlcheck returned an inconsistent report')
  return data
}
