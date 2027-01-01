// Finds pgfence and squawk for the SQL gate, and installs them when the machine has neither.
// A repo that took a newer Bedrock went red on a machine without pgfence and stayed red until a person installed it by hand
// (30 Dec 2026). The pair is pinned in sql-tools/package-lock.json, every archive by its sha512, and lands in the user's cache:
// nothing global, no install scripts, one download per machine and version.
//   order: the variable (PGFENCE, SQUAWK), then PATH, then the cache, then `npm ci` from the lock into the cache.
// A variable that names a missing file is a mistake to report, never one to paper over. SISO_SQL_TOOLS=off forbids the download.
// No tool is still no pass: the caller gets null with the reason and the one command that mends it.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findOnPath } from '../host/index.ts'

export const SQL_TOOLS = { pgfence: 'PGFENCE', squawk: 'SQUAWK' } as const
export type SqlToolName = keyof typeof SQL_TOOLS
export interface SqlToolFound { readonly path: string | null; readonly from: 'variable' | 'path' | 'cache' | 'installed' | 'none'; readonly why: string }
/** Fills `dir` (it holds the package.json and its lock) with node_modules; null when done, or the reason it failed. */
export type SqlToolInstaller = (dir: string, env: NodeJS.ProcessEnv) => string | null

const PINS = fileURLToPath(new URL('./sql-tools/', import.meta.url))
const FILES = ['package.json', 'package-lock.json'] as const
export const SQL_TOOLS_INSTALL = 'node .agents/siso-kit.ts tools install (in this repo: node bin/siso-kit.ts tools install)'

const npmCi: SqlToolInstaller = (dir, env) => {
  const npm = findOnPath('npm', env['PATH'] ?? '')
  if (npm === null) return 'npm is not on PATH'
  const r = spawnSync(npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=2', '--fetch-timeout=30000'],
    { cwd: dir, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 16 << 20 })
  if (r.error === undefined && r.status === 0) return null
  const said = `${r.stderr ?? ''}`.split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(0, 2).join(' | ').slice(0, 240)
  return `npm ci ${r.error === undefined ? `exited ${r.status ?? 'by signal'}` : `failed: ${r.error.message}`}${said === '' ? '' : `: ${said}`}`
}

/** One folder per lock, system and processor, so a new pin never meets the old files. Null without a home to keep it in. */
export function sqlToolsDir(env: NodeJS.ProcessEnv): string | null {
  const home = env['HOME'] ?? '', base = env['XDG_CACHE_HOME'] || (home === '' ? '' : join(home, '.cache'))
  if (base === '') return null
  const lock = createHash('sha256')
  for (const f of FILES) lock.update(readFileSync(join(PINS, f)))
  return join(base, 'siso-sql-tools', `${lock.digest('hex').slice(0, 16)}-${process.platform}-${process.arch}`)
}
const inCache = (dir: string, name: SqlToolName): string | null => findOnPath(join(dir, 'node_modules', '.bin', name))

/** Installs the pinned pair beside the cache folder and moves it in whole, so a cut-off download is never taken for a tool. */
export function installSqlTools(env: NodeJS.ProcessEnv, install: SqlToolInstaller = npmCi): string | null {
  const dir = sqlToolsDir(env)
  if (dir === null) return 'neither HOME nor XDG_CACHE_HOME is set, so there is no cache to install into'
  const stage = `${dir}.${randomUUID().slice(0, 8)}`
  try {
    mkdirSync(stage, { recursive: true })
    for (const f of FILES) copyFileSync(join(PINS, f), join(stage, f))
    const failed = install(stage, env)
    if (failed !== null) return failed
    const lacks = Object.keys(SQL_TOOLS).filter((n) => findOnPath(join(stage, 'node_modules', '.bin', n)) === null)
    if (lacks.length > 0) return `the install finished without ${lacks.join(' and ')}`
    // Another check may have finished first: its folder holds the same lock, so either one serves. A broken one is replaced.
    const whole = (): boolean => inCache(dir, 'pgfence') !== null && inCache(dir, 'squawk') !== null
    if (existsSync(dir) && !whole()) rmSync(dir, { recursive: true, force: true })
    try { renameSync(stage, dir) } catch (e) { if (!whole()) throw e }
    return null
  } catch (e) { return e instanceof Error ? e.message : String(e) } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function findSqlTool(name: SqlToolName, env: NodeJS.ProcessEnv, install: SqlToolInstaller = npmCi): SqlToolFound {
  const variable = SQL_TOOLS[name], named = env[variable] ?? ''
  if (named !== '') {
    const path = findOnPath(resolve(named))
    return path === null ? { path, from: 'none', why: `${variable} names ${named}, which is not a program here` } : { path, from: 'variable', why: '' }
  }
  const onPath = findOnPath(name, env['PATH'] ?? '')
  if (onPath !== null) return { path: onPath, from: 'path', why: '' }
  const dir = sqlToolsDir(env), cached = dir === null ? null : inCache(dir, name)
  if (cached !== null) return { path: cached, from: 'cache', why: '' }
  if (env['SISO_SQL_TOOLS'] === 'off') return { path: null, from: 'none', why: 'SISO_SQL_TOOLS=off forbids installing it' }
  const failed = installSqlTools(env, install), path = dir === null || failed !== null ? null : inCache(dir, name)
  return path === null ? { path, from: 'none', why: `installing it failed: ${failed ?? 'it is not in the cache'}` } : { path, from: 'installed', why: '' }
}
