// Build with cargo build --release --manifest-path crates/siso-sqlcheck/Cargo.toml.
// Supply binary or SISO_SQLCHECK for a target-specific build. Paths are checked in input order.
import { spawnSync } from 'node:child_process'
import { isRecord, parseJson } from '../contract/contract.api.ts'

export interface SqlFinding {
  readonly tool: 'pgfence' | 'squawk' | 'guard'
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly message: string
}

export interface AllowedFinding extends SqlFinding {
  readonly reason: string
}

export interface NativeSqlOptions {
  readonly files: readonly string[]
  readonly binary?: string | undefined
  readonly cwd?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly timeoutMs?: number | undefined
  readonly additive?: boolean | undefined
  readonly protectedTables?: readonly string[] | undefined
  readonly requireRls?: boolean | undefined
  readonly rlsExempt?: readonly string[] | undefined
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

const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const strings = (v: unknown): boolean => Array.isArray(v) && v.every(nonempty)
const positive = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const table = (v: unknown): boolean => isRecord(v) && nonempty(v['schema']) && nonempty(v['table']) &&
  strings(v['columns']) && strings(v['policies']) && typeof v['rls'] === 'boolean' && Array.isArray(v['constraints']) &&
  v['constraints'].every((c: unknown) => isRecord(c) && (c['name'] === null || nonempty(c['name'])) &&
    nonempty(c['kind']) && typeof c['valid'] === 'boolean')
const findingFor = (paths: ReadonlySet<string>) => (v: unknown): v is SqlFinding =>
  isRecord(v) && v['tool'] === 'guard' && nonempty(v['file']) && paths.has(v['file']) &&
  positive(v['line']) && nonempty(v['message']) && nonempty(v['rule'])
const report = (v: unknown, files: readonly string[]): v is NativeSqlReport => {
  const paths = new Set(files)
  const isFinding = findingFor(paths)
  const isAllowed = (a: unknown): a is AllowedFinding =>
    isFinding(a) && 'reason' in a && nonempty(a.reason) && Object.keys(a).length === 6
  return isRecord(v) && Object.keys(v).length === 6 && v['files'] === files.length && positive(v['statements']) &&
    isRecord(v['catalog']) && Array.isArray(v['catalog']['tables']) && v['catalog']['tables'].every(table) &&
    Array.isArray(v['findings']) && v['findings'].every((f) => isFinding(f) && Object.keys(f).length === 5) &&
    Array.isArray(v['allowed']) && v['allowed'].every(isAllowed) &&
    typeof v['elapsed_ms'] === 'number' && Number.isFinite(v['elapsed_ms']) && v['elapsed_ms'] >= 0
}

/** Findings are data. Usage, I/O, parse errors and malformed responses throw and cannot pass a check. */
export function checkSqlNative(o: NativeSqlOptions): NativeSqlReport {
  const args: string[] = []
  if (o.additive) args.push('--additive')
  if (o.requireRls) args.push('--require-rls')
  for (const name of o.protectedTables ?? []) args.push('--protected-tables', name)
  for (const name of o.rlsExempt ?? []) args.push('--rls-exempt', name)
  const env = o.env ?? process.env
  const binary = o.binary ?? env['SISO_SQLCHECK'] ?? 'siso-sqlcheck'
  const result = spawnSync(binary, [...args, '--', ...o.files], {
    cwd: o.cwd, encoding: 'utf8', maxBuffer: 64 << 20, timeout: o.timeoutMs ?? 60_000, env: { ...env, TZ: 'UTC' },
  })
  if (result.error) throw result.error
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(result.stderr.trim() || `siso-sqlcheck failed (${result.signal ?? result.status})`)
  }
  const data: unknown = parseJson(result.stdout)
  if (!report(data, o.files) || (data.findings.length > 0) !== (result.status === 1)) {
    throw new Error('siso-sqlcheck returned an inconsistent report')
  }
  return data
}
