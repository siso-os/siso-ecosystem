// src/stdout-diet.ts — Bounded stdout wrapper with head + root-cause error preservation + tail + full spill log.
// Zero dependencies, $0, 0 tokens. Scrubs NODE_TEST_CONTEXT and propagates exact child exit code.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CAST_ABI_SCHEMA, EXIT_OK, EXIT_USAGE, scrubbedEnv } from './forge/forge-abi.ts'
import { parseJson } from './parse-json.ts'

export const DEFAULT_BUDGET_BYTES = 4096
const ERROR_LINE_RE = /\b(?:ERROR|FAIL(?:ED|URE)?|FATAL|Exception|AssertionError|Traceback|SyntaxError|TypeError|ReferenceError|panic:)\b/i

export interface StdoutDietOptions {
  readonly cmd: readonly string[]
  readonly budgetBytes?: number
  readonly spillDir?: string | undefined
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly dryRun?: boolean
}

export interface StdoutDietReport {
  readonly schema: typeof CAST_ABI_SCHEMA
  readonly ok: boolean
  readonly exitCode: number
  readonly scriptId: 'siso-stdout-diet'
  readonly truncated: boolean
  readonly rawBytes: number
  readonly outputBytes: number
  readonly budgetBytes: number
  readonly spillPath: string | null
  readonly preservedErrorLines: number
  readonly jsonStructural?: boolean
  readonly summary: string
  readonly dryRun?: boolean
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

function shrinkJsonValue(v: unknown, maxStr: number, maxArr: number, depth: number): unknown {
  if (depth > 5) return '[…]'
  if (typeof v === 'string') return v.length > maxStr ? `${v.slice(0, maxStr)}…(+${v.length - maxStr}c)` : v
  if (Array.isArray(v)) {
    const kept = v.slice(0, maxArr).map((x) => shrinkJsonValue(x, maxStr, maxArr, depth + 1))
    if (v.length > maxArr) kept.push(`…(+${v.length - maxArr} items)`)
    return kept
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(v as Record<string, unknown>)
    for (const [k, val] of entries.slice(0, maxArr * 3)) out[k] = shrinkJsonValue(val, maxStr, maxArr, depth + 1)
    if (entries.length > maxArr * 3) out['_omittedKeys'] = entries.length - maxArr * 3
    return out
  }
  return v
}

/** Preserve valid JSON structure when shrinking oversized JSON output (inspired by Cloudflare Code Mode MIT truncate). */
function tryStructuralJsonTruncate(raw: string, budgetBytes: number, spillPath: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  let parsed: unknown
  try { parsed = parseJson(trimmed) } catch { return null }
  const rawBytes = Buffer.byteLength(raw, 'utf8')
  for (const [maxArr, maxStr] of [[8, 120], [4, 80], [2, 48], [1, 24]] as const) {
    const payload = { _truncated: true, _rawBytes: rawBytes, _spillPath: spillPath, data: shrinkJsonValue(parsed, maxStr, maxArr, 0) }
    const s = JSON.stringify(payload)
    if (Buffer.byteLength(s, 'utf8') <= budgetBytes) return s
  }
  return null
}

/** Compress raw output to <= budgetBytes while preserving valid JSON or head + error lines + tail. */
function compressOutput(raw: string, budgetBytes: number, spillPath: string): { summary: string; preservedErrorLines: number; jsonStructural: boolean } {
  const buf = Buffer.from(raw, 'utf8')
  if (buf.length <= budgetBytes) return { summary: raw, preservedErrorLines: 0, jsonStructural: false }
  const jsonSummary = tryStructuralJsonTruncate(raw, budgetBytes, spillPath)
  if (jsonSummary !== null) return { summary: jsonSummary, preservedErrorLines: 0, jsonStructural: true }

  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const marker = `\n...[stdout-diet: ${buf.length} B -> <=${budgetBytes} B | full log: ${spillPath}]...\n`
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const avail = Math.max(64, budgetBytes - markerBytes)

  const errLines: string[] = []
  const seenErr = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? ''
    if (ERROR_LINE_RE.test(l) && !seenErr.has(l)) {
      seenErr.add(l)
      errLines.push(`L${i + 1}: ${l.slice(0, 220)}`)
      if (errLines.length >= 12) break
    }
  }

  const errBlock = errLines.length > 0 ? `[ERRORS PRESERVED (${errLines.length})]\n${errLines.join('\n')}\n` : ''
  const errBudget = Math.min(Buffer.byteLength(errBlock, 'utf8'), Math.floor(avail * 0.45))
  const trimmedErr = errBudget > 0 ? Buffer.from(errBlock, 'utf8').subarray(0, errBudget).toString('utf8') : ''
  const rem = Math.max(32, avail - Buffer.byteLength(trimmedErr, 'utf8'))
  const headBudget = Math.floor(rem * 0.45)
  const tailBudget = Math.max(16, rem - headBudget)

  const head = buf.subarray(0, headBudget).toString('utf8')
  const tail = buf.subarray(Math.max(0, buf.length - tailBudget)).toString('utf8')
  let summary = `${head}${marker}${trimmedErr}${tail}`
  if (Buffer.byteLength(summary, 'utf8') > budgetBytes) {
    summary = Buffer.from(summary, 'utf8').subarray(0, budgetBytes).toString('utf8')
  }
  return { summary, preservedErrorLines: errLines.length, jsonStructural: false }
}

/** Run a command without shell interpolation, cap output to budgetBytes, spill full output when exceeded. */
export function runStdoutDiet(opts: StdoutDietOptions): StdoutDietReport {
  const t0 = performance.now()
  const budgetBytes = Math.max(256, opts.budgetBytes ?? DEFAULT_BUDGET_BYTES)
  const spillDir = resolve(opts.spillDir ?? join(tmpdir(), 'siso-stdout-diet'))
  const [bin, ...args] = opts.cmd
  if (!bin) {
    return {
      schema: CAST_ABI_SCHEMA, ok: false, exitCode: EXIT_USAGE, scriptId: 'siso-stdout-diet',
      truncated: false, rawBytes: 0, outputBytes: 0, budgetBytes, spillPath: null, preservedErrorLines: 0,
      summary: 'missing command after --', wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
    }
  }
  if (opts.dryRun) {
    return {
      schema: CAST_ABI_SCHEMA, ok: true, exitCode: EXIT_OK, scriptId: 'siso-stdout-diet',
      truncated: false, rawBytes: 0, outputBytes: 0, budgetBytes, spillPath: null, preservedErrorLines: 0,
      summary: `dry-run: ${opts.cmd.join(' ')}`, dryRun: true, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
    }
  }

  const res = spawnSync(bin, args, {
    cwd: opts.cwd ?? process.cwd(),
    env: scrubbedEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeoutMs ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  const exitCode = res.error ? EXIT_USAGE : (res.status ?? 1)
  const combined = [res.stdout ?? '', res.stderr ?? '',
    res.error ? res.error.message : ''].filter(Boolean).join(res.stdout && res.stderr ? '\n' : '')
  const rawBytes = Buffer.byteLength(combined, 'utf8')

  if (rawBytes <= budgetBytes) {
    return {
      schema: CAST_ABI_SCHEMA, ok: exitCode === 0, exitCode, scriptId: 'siso-stdout-diet',
      truncated: false, rawBytes, outputBytes: rawBytes, budgetBytes, spillPath: null, preservedErrorLines: 0,
      summary: combined, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
    }
  }

  mkdirSync(spillDir, { recursive: true })
  const hash = createHash('sha256').update(combined).digest('hex').slice(0, 10)
  const spillPath = join(spillDir, `stdout-diet-${Date.now()}-${hash}.log`)
  writeFileSync(spillPath, combined, 'utf8')
  const { summary, preservedErrorLines, jsonStructural } = compressOutput(combined, budgetBytes, spillPath)
  const outputBytes = Buffer.byteLength(summary, 'utf8')

  return {
    schema: CAST_ABI_SCHEMA, ok: exitCode === 0, exitCode, scriptId: 'siso-stdout-diet',
    truncated: true, rawBytes, outputBytes, budgetBytes, spillPath, preservedErrorLines,
    ...(jsonStructural ? { jsonStructural: true } : {}),
    summary, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  }
}
