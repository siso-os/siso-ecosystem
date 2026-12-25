// src/atomic-write.ts — Atomic dataset/file writer with format, min-rows, and min-bytes guards (NEON-SMS-5 #10).
// Never truncates or corrupts an existing target on producer failure, corrupt JSON/JSONL, or row-floor violation.
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE, scrubbedEnv } from './forge/forge-abi.ts'
import { parseJson } from './parse-json.ts'
import { reportError } from './report-error.ts'

export type AtomicFormat = 'text' | 'json' | 'jsonl'

export interface AtomicWriteOptions {
  readonly target: string
  readonly format?: AtomicFormat
  readonly minRows?: number
  readonly minBytes?: number
  readonly dryRun?: boolean
  readonly cmd?: readonly string[] | undefined
  readonly content?: string | undefined
  readonly cwd?: string
  readonly timeoutMs?: number
}

export interface AtomicWriteReport {
  readonly schema: typeof CAST_ABI_SCHEMA
  readonly ok: boolean
  readonly exitCode: number
  readonly scriptId: 'siso-atomic-write'
  readonly target: string
  readonly format: AtomicFormat
  readonly written: boolean
  readonly dryRun: boolean
  readonly bytes: number
  readonly rows: number
  readonly sha256: string | null
  readonly error?: string
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

function validatePayload(content: string, format: AtomicFormat, minRows: number, minBytes: number): { ok: boolean; bytes: number; rows: number;
  error?: string } {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes < minBytes) return { ok: false, bytes, rows: 0, error: `payload ${bytes} B below --min-bytes ${minBytes}` }
  let rows = 0
  if (format === 'json') {
    let parsed: unknown
    try { parsed = parseJson(content) } catch (e) { return { ok: false, bytes, rows: 0, error: `invalid JSON: ${(e as Error).message}` } }
    rows = Array.isArray(parsed) ? parsed.length : (parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 1)
  } else if (format === 'jsonl') {
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0)
    for (let i = 0; i < lines.length; i++) {
      try { parseJson(lines[i] ?? '') } catch (e) { return { ok: false, bytes, rows: i, error: `invalid JSONL line ${i + 1}: ${(e as Error).message}` } }
    }
    rows = lines.length
  } else {
    rows = content.length === 0 ? 0 : content.split(/\r?\n/).filter((l) => l.length > 0).length
  }
  if (rows < minRows) return { ok: false, bytes, rows, error: `row count ${rows} below --min-rows ${minRows}` }
  return { ok: true, bytes, rows }
}

/** Capture producer stdout (or inline content), validate format/floors, then fsync+rename atomically. */
export function runAtomicWrite(opts: AtomicWriteOptions): AtomicWriteReport {
  const t0 = performance.now()
  const format: AtomicFormat = opts.format ?? 'text'
  const minRows = Math.max(0, opts.minRows ?? 0)
  const minBytes = Math.max(0, opts.minBytes ?? 0)
  const dryRun = opts.dryRun === true
  const absTarget = resolve(opts.target)
  const fail = (exitCode: number, error: string, bytes = 0, rows = 0): AtomicWriteReport => ({
    schema: CAST_ABI_SCHEMA, ok: false, exitCode, scriptId: 'siso-atomic-write', target: absTarget,
    format, written: false, dryRun, bytes, rows, sha256: null, error, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  })

  if (!opts.target.trim()) return fail(EXIT_USAGE, 'missing --target')
  let payload = opts.content
  if (payload === undefined) {
    const cmd = opts.cmd ?? []
    if (cmd.length === 0) return fail(EXIT_USAGE, 'provide content or -- <cmd...>')
    const res = spawnSync(cmd[0] ?? '', cmd.slice(1), {
      cwd: opts.cwd ?? process.cwd(), env: scrubbedEnv(), encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024,
    })
    if (res.error) return fail(EXIT_USAGE, `producer failed to spawn: ${res.error.message}`)
    if ((res.status ?? 1) !== 0) return fail(EXIT_FAIL, `producer exited ${res.status ?? 1}: ${(res.stderr ?? '').trim().slice(0, 240)}`)
    payload = res.stdout ?? ''
  }

  const check = validatePayload(payload, format, minRows, minBytes)
  if (!check.ok) return fail(EXIT_FAIL, check.error ?? 'validation failed', check.bytes, check.rows)
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex')
  if (dryRun) {
    return {
      schema: CAST_ABI_SCHEMA, ok: true, exitCode: EXIT_OK, scriptId: 'siso-atomic-write', target: absTarget,
      format, written: false, dryRun: true, bytes: check.bytes, rows: check.rows, sha256: digest,
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
    }
  }

  mkdirSync(dirname(absTarget), { recursive: true })
  const tmpPath = `${absTarget}.atomic-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tmpPath, 'wx', 0o644)
    writeSync(fd, payload, 0, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmpPath, absTarget)
  } catch (e) {
    if (fd !== null) { try { closeSync(fd) } catch (closeError) { reportError(`close ${tmpPath}`, closeError) } }
    try { rmSync(tmpPath, { force: true }) } catch (cleanupError) { reportError(`remove ${tmpPath}`, cleanupError) }
    return fail(EXIT_FAIL, `atomic write failed: ${(e as Error).message}`, check.bytes, check.rows)
  }

  return {
    schema: CAST_ABI_SCHEMA, ok: true, exitCode: EXIT_OK, scriptId: 'siso-atomic-write', target: absTarget,
    format, written: true, dryRun: false, bytes: check.bytes, rows: check.rows, sha256: digest,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  }
}
