// supply-lock: SHA-256 digests of the external toolchain binaries the checks trust (oxlint, TypeScript 7, ast-grep, bwrap),
// recorded per platform in supply-lock.json and checked before they are believed. npm's lockfile pins the tarball; this
// pins the bytes that actually run, so a binary swapped after install (or a shim pointing elsewhere) is caught.
// A tool is every file its candidates match: the npm shim and the platform's native binary (`*` spans one directory
// level). A system tool is found on PATH; only its file name is recorded, never the directory it sits in.
//   supply-lock.ts record [--repo DIR] [--lock FILE]           write this platform's digests
//   supply-lock.ts check  [--repo DIR] [--lock FILE] [--strict] compare; advisory exits 0, --strict exits 1 on drift
// Exit 0 matching (or advisory), 1 drift under --strict, 2 usage or an unreadable lock.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isRecord, parseJson } from '../contract/contract.api.ts'
import { findOnPath } from '../host/index.ts'

export const LOCK_FILE = 'supply-lock.json'
export interface ToolSpec { readonly name: string; readonly repo?: readonly string[]; readonly system?: string }
export const TOOLS: readonly ToolSpec[] = [
  { name: 'oxlint', repo: ['node_modules/oxlint/bin/oxlint', 'node_modules/@oxlint/*/*.node'] },
  { name: 'tsgo', repo: ['node_modules/@typescript/native-preview/bin/tsgo',
    'node_modules/@typescript/native-preview-*/lib/tsgo'] },
  { name: 'tsc7', repo: ['node_modules/@typescript/native/bin/tsc', 'node_modules/@typescript/native/lib/*.js',
    'node_modules/@typescript/typescript-*/lib/tsc'] },
  { name: 'ast-grep', repo: ['node_modules/@ast-grep/cli/ast-grep', 'node_modules/@ast-grep/cli-*/ast-grep'] },
  { name: 'bwrap', system: 'bwrap' },
]
export type Digests = Readonly<Record<string, string>>
export type Lock = Readonly<Record<string, Readonly<Record<string, Digests>>>>

export const platformKey = (): string => `${process.platform}-${process.arch}`
const sha = (file: string): string => createHash('sha256').update(readFileSync(realpathSync(file))).digest('hex')

/** Repo-relative files a pattern names; `*` matches within one path segment. */
function expand(repo: string, pattern: string): string[] {
  let paths = ['']
  for (const seg of pattern.split('/')) {
    const re = new RegExp(`^${seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`)
    paths = paths.flatMap((p) => {
      const dir = join(repo, p)
      if (!seg.includes('*')) return existsSync(join(dir, seg)) ? [p ? `${p}/${seg}` : seg] : []
      if (!existsSync(dir)) return []
      return readdirSync(dir).filter((e) => re.test(e)).toSorted().map((e) => (p ? `${p}/${e}` : e))
    })
  }
  return paths.filter((p) => statSync(join(repo, p)).isFile())
}

/** Every file of every tool as it resolves here, name (repo-relative, or PATH:<name>) to digest. */
export function digests(repo: string, tools: readonly ToolSpec[] = TOOLS,
  pathEnv = process.env['PATH'] ?? ''): Record<string, Digests> {
  const out: Record<string, Digests> = {}
  for (const t of tools) {
    const files: Record<string, string> = {}
    for (const f of (t.repo ?? []).flatMap((p) => expand(repo, p))) files[f] = sha(join(repo, f))
    const sys = t.system === undefined ? null : findOnPath(t.system, pathEnv)
    if (sys !== null && t.system !== undefined) files[`PATH:${t.system}`] = sha(sys)
    out[t.name] = files
  }
  return out
}

/** Drift lines: a tool or file absent from the lock, missing now, or with a different digest (a tampered binary). */
export function drift(locked: Readonly<Record<string, Digests>> | undefined,
  now: Readonly<Record<string, Digests>>): string[] {
  if (locked === undefined) return [`no lock for ${platformKey()}: run supply-lock.ts record`]
  const out: string[] = []
  for (const tool of [...new Set([...Object.keys(locked), ...Object.keys(now)])].toSorted()) {
    const was = locked[tool] ?? {}, is = now[tool] ?? {}
    for (const f of [...new Set([...Object.keys(was), ...Object.keys(is)])].toSorted()) {
      if (is[f] === undefined) out.push(`${tool}: ${f} is locked but missing`)
      else if (was[f] === undefined) out.push(`${tool}: ${f} is not in the lock`)
      else if (was[f] !== is[f]) out.push(
        `${tool}: ${f} sha256 ${is[f].slice(0, 12)}, locked ${was[f].slice(0, 12)}: the binary changed`)
    }
  }
  return out
}

export function readLock(file: string): Lock {
  if (!existsSync(file)) return {}
  const doc = parseJson(readFileSync(file, 'utf8'))
  if (!isRecord(doc) || doc['schema'] !== 'siso.supply-lock/1' || !isRecord(doc['platforms'])) {
    throw new Error(`${file}: not siso.supply-lock/1`)
  }
  const lock: Record<string, Record<string, Digests>> = {}
  for (const [plat, tools] of Object.entries(doc['platforms'])) {
    lock[plat] = Object.fromEntries(Object.entries(isRecord(tools) ? tools : {}).map(([k, v]) => [k, isRecord(v)
      ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}]))
  }
  return lock
}

export function main(argv: readonly string[]): number {
  try {
    const p = parseArgs({ args: [...argv], allowPositionals: true, options: {
      repo: { type: 'string', default: '.' }, lock: { type: 'string' }, strict: { type: 'boolean', default: false } } })
    const cmd = p.positionals[0]
    const repo = resolve(p.values.repo)
    const file = resolve(repo, p.values.lock ?? LOCK_FILE)
    const lock = readLock(file)
    if (cmd === 'record') {
      const platforms = { ...lock, [platformKey()]: digests(repo) }
      const sorted = Object.fromEntries(Object.entries(platforms).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      writeFileSync(file, `${JSON.stringify({ schema: 'siso.supply-lock/1', platforms: sorted }, null, 1)}\n`)
      process.stdout.write(`supply-lock: recorded ${platformKey()} in ${file}\n`)
      return 0
    }
    if (cmd !== 'check') {
      process.stderr.write('usage: supply-lock.ts record|check [--repo DIR] [--lock FILE] [--strict]\n')
      return 2
    }
    const lines = drift(lock[platformKey()], digests(repo))
    for (const l of lines) process.stdout.write(`supply-lock: ${l}\n`)
    const verdict = lines.length ? `${lines.length} drift(s)` : 'every tool matches'
    process.stdout.write(`supply-lock: ${verdict}${p.values.strict ? '' : ' (advisory)'}\n`)
    return lines.length && p.values.strict ? 1 : 0
  } catch (error) {
    process.stderr.write(`supply-lock: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
