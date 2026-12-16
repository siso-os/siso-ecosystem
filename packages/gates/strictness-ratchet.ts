// strictness-ratchet: a shrink-only TypeScript strictness ratchet. For each stricter compiler flag a repo is not yet
// clean under (noUncheckedIndexedAccess first), the per-file error counts the type checker reports with the flag on
// are kept in a baseline JSON. A file whose count rises, or a file new to the list, is red; a count that drops is
// green with a line telling you to tighten the baseline (--write), which never raises a count it already holds.
//   strictness-ratchet.ts [--repo DIR] [--baseline FILE] [--tsc BIN] [--write]
//   exit 0 at or under the baseline, 1 a rise (one line per file, flag and count), 2 usage or a checker that crashed
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isRecord, parseJson } from '../contract/contract.api.ts'

export const BASELINE = 'strictness-baseline.json'
export const DEFAULT_FLAGS = ['noUncheckedIndexedAccess', 'exactOptionalPropertyTypes',
  'noPropertyAccessFromIndexSignature'] as const
export type Counts = Readonly<Record<string, number>>
export interface Baseline { readonly schema: 'siso.strictness/1'; readonly flags: Readonly<Record<string, Counts>> }
export interface Ratchet { readonly rises: readonly string[]; readonly drops: readonly string[] }

/** Per-file error counts from `tsc --pretty false` output (`file(line,col): error TSnnnn: ...`). */
export function countErrors(output: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const m of output.matchAll(/^(.+?)\(\d+,\d+\): error TS\d+:/gm)) {
    const file = (m[1] ?? '').replaceAll('\\', '/')
    out[file] = (out[file] ?? 0) + 1
  }
  return out
}

/** Compare a measure with the baseline: any per-file rise is red, any drop is a tighten hint. */
export function compare(base: Baseline, measured: Readonly<Record<string, Counts>>): Ratchet {
  const rises: string[] = [], drops: string[] = []
  for (const [flag, files] of Object.entries(measured)) {
    const was = base.flags[flag] ?? {}
    for (const file of [...new Set([...Object.keys(was), ...Object.keys(files)])].toSorted()) {
      const before = was[file] ?? 0, now = files[file] ?? 0
      const at = `${file}: ${now} ${flag} error(s), baseline ${before}`
      if (now > before) rises.push(`${at} (+${now - before}); fix the new ones`)
      else if (now < before) drops.push(`${at}; tighten it with --write`)
    }
  }
  return { rises, drops }
}

/** The baseline lowered to the measure, never raised: a flag or file it does not hold enters at its count only once. */
export function tighten(base: Baseline, measured: Readonly<Record<string, Counts>>): Baseline {
  const flags: Record<string, Counts> = {}
  for (const [flag, files] of Object.entries(measured)) {
    const was = base.flags[flag]
    const next: Record<string, number> = {}
    for (const [file, n] of Object.entries(files).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
      const held = was?.[file]
      if (was === undefined || held !== undefined) next[file] = Math.min(n, held ?? n)
    }
    flags[flag] = next
  }
  return { schema: 'siso.strictness/1', flags }
}

export function readBaseline(file: string): Baseline {
  if (!existsSync(file)) return { schema: 'siso.strictness/1', 
    flags: Object.fromEntries(DEFAULT_FLAGS.map((f) => [f, {}])) }
  const doc = parseJson(readFileSync(file, 'utf8'))
  if (!isRecord(doc) || doc['schema'] !== 'siso.strictness/1' || !isRecord(doc['flags'])) {
    throw new Error(`${file}: not siso.strictness/1`)
  }
  const flags: Record<string, Counts> = {}
  for (const [flag, files] of Object.entries(doc['flags'])) {
    const counts = isRecord(files) ? Object.entries(files) : []
    flags[flag] = Object.fromEntries(counts.filter((e): e is [string, number] => Number.isInteger(e[1])))
  }
  return { schema: 'siso.strictness/1', flags }
}

/** Run the checker once per flag with that flag forced on; a crash (no diagnostics, non-zero, no output) throws. */
export function measure(repo: string, tsc: string, flags: readonly string[]): Record<string, Counts> {
  const out: Record<string, Counts> = {}
  for (const flag of flags) {
    const r = spawnSync(tsc, ['-p', join(repo, 'tsconfig.json'), '--noEmit', '--pretty', 'false', `--${flag}`],
      { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 })
    const counts = countErrors(r.stdout ?? '')
    if (r.status !== 0 && Object.keys(counts).length === 0) {
      throw new Error(`${tsc} --${flag} failed: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`)
    }
    out[flag] = counts
  }
  return out
}

export function main(argv: readonly string[]): number {
  try {
    const { values: v } = parseArgs({ args: [...argv], options: { repo: { type: 'string', default: '.' },
      baseline: { type: 'string' }, tsc: { type: 'string' }, write: { type: 'boolean', default: false } } })
    const repo = resolve(v.repo)
    const file = resolve(repo, v.baseline ?? BASELINE)
    const base = readBaseline(file)
    const bin = join(repo, 'node_modules', '.bin')
    const tsc = v.tsc ?? join(bin, existsSync(join(bin, 'tsgo')) ? 'tsgo' : 'tsc')
    const measured = measure(repo, tsc, Object.keys(base.flags))
    if (v.write) {
      writeFileSync(file, `${JSON.stringify(tighten(base, measured), null, 2)}\n`)
      process.stdout.write(`strictness-ratchet: wrote ${file}\n`)
      return 0
    }
    const { rises, drops } = compare(base, measured)
    for (const l of rises) process.stdout.write(`strictness-ratchet: rise ${l}\n`)
    for (const l of drops) process.stdout.write(`strictness-ratchet: drop ${l}\n`)
    const total = Object.values(measured).reduce((n, c) => n + Object.values(c).reduce((a, b) => a + b, 0), 0)
    const under = Object.keys(measured).join(', ')
    process.stdout.write(`strictness-ratchet: ${rises.length ? 'RED' : 'ok'}, ${total} error(s) under ${under}\n`)
    return rises.length ? 1 : 0
  } catch (error) {
    process.stderr.write(`strictness-ratchet: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
