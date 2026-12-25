// Run a CLI entry in-process and keep what it wrote, so exact output and exit codes can be asserted.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function capture<T>(fn: () => T): { value: T; out: string; err: string } {
  let out = '', err = ''
  const stdout = process.stdout.write, stderr = process.stderr.write
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => { err += String(chunk); return true }) as typeof process.stderr.write
  try { return { value: fn(), get out() { return out }, get err() { return err } } } finally {
    process.stdout.write = stdout
    process.stderr.write = stderr
  }
}

const made: string[] = []
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }) })
export function tmp(prefix = 'rest-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}

/** Report objects carry a measured duration; drop it so the rest compares exactly. */
export function timeless<T extends object>(value: T): Omit<T, 'wallMs'> {
  const { wallMs, ...rest } = value as T & { wallMs?: unknown }
  if (typeof wallMs !== 'number' || wallMs < 0) throw new Error(`wallMs missing: ${String(wallMs)}`)
  return rest as Omit<T, 'wallMs'>
}
