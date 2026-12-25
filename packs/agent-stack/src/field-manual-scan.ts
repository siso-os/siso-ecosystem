// src/field-manual-scan.ts — Live host + SISO ecosystem capability discovery (OSS-clean, zero shellouts).
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs'
import { arch, cpus, homedir, platform, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { isRecord, parseJson } from './parse-json.ts'
import { reportUnlessMissing } from './report-error.ts'

export interface MachineSnapshot {
  readonly os: string; readonly arch: string; readonly cpuCores: number; readonly ramGiB: number
  readonly nodeVersion: string; readonly diskFreeGiB: number | null; readonly diskLow: boolean
  readonly pgBin: string | null; readonly tools: readonly string[]; readonly missingTools: readonly string[]
  readonly kitPins: readonly string[]; readonly agentKitReleases: readonly string[]
  readonly limaVms: readonly string[]; readonly localSisoBins: readonly string[]
}

export interface RepoCiEntry { readonly name: string; readonly path: string; readonly commands: readonly string[] }

export interface EcosystemSnapshot {
  readonly bedrock: { readonly path: string; readonly version: string | null; readonly scripts: readonly string[] } | null
  readonly agentStack: { readonly path: string; readonly version: string | null; readonly bins: readonly string[]; readonly skills: readonly string[];
    readonly spellCount: number }
  readonly sisoOs: { readonly path: string; readonly capabilities: readonly { readonly id: string; readonly owner: string }[]; readonly hasCiRun: boolean;
    readonly hasWarmCiCtl: boolean } | null
  readonly localCiRepos: readonly RepoCiEntry[]
}

const TOOL_CANDIDATES = ['git', 'gh', 'node', 'python3', 'ast-grep', 'caddy', 'ffmpeg', 'limactl', 'docker', 'colima'] as const
const PG_BIN_DIRS = [
  '/opt/homebrew/opt/postgresql@16/bin',
  '/opt/homebrew/opt/postgresql@17/bin',
  '/usr/local/opt/postgresql@16/bin',
  '/usr/lib/postgresql/16/bin',
  '/usr/lib/postgresql/17/bin',
] as const

function tildePath(abs: string, home: string): string {
  const normHome = home.endsWith('/') ? home.slice(0, -1) : home
  if (abs === normHome) return '~'
  if (abs.startsWith(`${normHome}/`)) return `~/${abs.slice(normHome.length + 1)}`
  return abs
}

function safeReadJson(path: string): Record<string, unknown> | null {
  try {
    const raw = parseJson(readFileSync(path, 'utf8'))
    return isRecord(raw) ? raw : null
  } catch {
    return null
  }
}

export function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path)
    return st.isFile() && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

export function listSubdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .toSorted()
  } catch {
    return []
  }
}

function searchPathDirs(home: string, env: NodeJS.ProcessEnv): string[] {
  const raw = (env['PATH'] ?? '').split(':').filter(Boolean)
  const extra = [join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  return [...new Set([...raw, ...extra])]
}

function findInDirs(bin: string, dirs: readonly string[]): string | null {
  for (const d of dirs) {
    if (!d) continue
    const full = join(d, bin)
    if (isExecutableFile(full)) return full
  }
  return null
}

function detectPgBin(home: string, env: NodeJS.ProcessEnv): string | null {
  const envPg = env['PG_BIN']?.trim()
  if (envPg && isExecutableFile(join(envPg, 'pg_ctl'))) return envPg
  const fromPath = findInDirs('pg_ctl', searchPathDirs(home, env))
  if (fromPath) return dirname(fromPath)
  for (const dir of PG_BIN_DIRS) {
    if (isExecutableFile(join(dir, 'pg_ctl'))) return dir
  }
  return null
}

function listLocalSisoBins(home: string): string[] {
  const dir = join(home, '.local/bin')
  try {
    const interesting = /^(?:siso-|quiet-pass$|factory$|tf$|wg$|ci-run$|.*-ci-keep$)/
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => interesting.test(e.name) && (e.isFile() || e.isSymbolicLink()))
      .map((e) => e.name)
      .filter((name) => isExecutableFile(join(dir, name)))
      .toSorted()
  } catch {
    return []
  }
}

function detectDiskFreeGiB(targetDir: string): number | null {
  try {
    const st = statfsSync(existsSync(targetDir) ? targetDir : '/')
    return Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(1))
  } catch {
    return null
  }
}

export function discoverMachineCapabilities(homeDir: string = homedir(), env: NodeJS.ProcessEnv = process.env): MachineSnapshot {
  const dirs = searchPathDirs(homeDir, env)
  const tools: string[] = []
  const missingTools: string[] = []
  for (const t of TOOL_CANDIDATES) {
    if (findInDirs(t, dirs)) tools.push(t)
    else missingTools.push(t)
  }
  const diskFreeGiB = detectDiskFreeGiB(homeDir)
  const kitStore = env['SISO_KIT_STORE']?.trim() || join(homeDir, '.cache/siso-kit')
  const kitPins = listSubdirs(kitStore).filter((n) => /^[0-9a-f]{7,40}$/.test(n))
  const agentKitReleases = listSubdirs(join(homeDir, '.local/share/siso/agent-kit/releases')).filter((n) => /^[0-9a-f]{7,40}$/.test(n))
  const limaVms = listSubdirs(join(homeDir, '.lima')).filter((n) => existsSync(join(homeDir, '.lima', n, 'lima.yaml')))
  return {
    os: platform(),
    arch: arch(),
    cpuCores: cpus().length,
    ramGiB: Math.round(totalmem() / (1024 ** 3)),
    nodeVersion: process.version,
    diskFreeGiB,
    diskLow: diskFreeGiB !== null && diskFreeGiB < 40,
    pgBin: detectPgBin(homeDir, env),
    tools,
    missingTools,
    kitPins,
    agentKitReleases,
    limaVms,
    localSisoBins: listLocalSisoBins(homeDir),
  }
}

function discoverWarmCiLauncher(repoDir: string): string | null {
  const warmDir = join(repoDir, 'ops/warm-ci')
  try {
    for (const ent of readdirSync(warmDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile() || ent.name.includes('.')) continue
      if (isExecutableFile(join(warmDir, ent.name))) return `ops/warm-ci/${ent.name}`
    }
  } catch (error) { reportUnlessMissing('warm-ci launchers unreadable', error) }
  return null
}

function inspectRepoCi(repoDir: string, homeDir: string): RepoCiEntry | null {
  if (!existsSync(repoDir)) return null
  const commands: string[] = []
  if (existsSync(join(repoDir, 'ops/ci/local-verify.ts'))) {
    commands.push('node ops/ci/local-verify.ts --verify-only', 'node ops/ci/local-verify.ts')
  }
  const warm = discoverWarmCiLauncher(repoDir)
  if (warm) commands.push(`${warm} --mode focus`, `${warm} --mode pr`)
  if (existsSync(join(repoDir, 'ops/ci-v3/verify-all.ts'))) commands.push('node ops/ci-v3/verify-all.ts --mode pr-fast')
  if (existsSync(join(repoDir, 'bin/ci-run'))) commands.push('bin/ci-run --changed', 'bin/ci-run --inventory')
  const pkg = safeReadJson(join(repoDir, 'package.json'))
  const scripts = pkg?.['scripts'] && typeof pkg['scripts'] === 'object' ? (pkg['scripts'] as Record<string, unknown>) : null
  if (scripts) {
    if (typeof scripts['verify'] === 'string') commands.push('TZ=UTC npm run verify')
    if (typeof scripts['check:fast'] === 'string') commands.push('npm run check:fast -- <files>')
    if (typeof scripts['gates'] === 'string') commands.push('npm run gates')
    if (typeof scripts['typecheck'] === 'string') commands.push('npm run typecheck')
    if (typeof scripts['test'] === 'string' && commands.length === 0) commands.push('npm test')
  }
  return commands.length > 0 ? { name: basename(repoDir), path: tildePath(repoDir, homeDir), commands } : null
}

function extractCapabilities(sisoOsDir: string): { id: string; owner: string }[] {
  const doc = safeReadJson(join(sisoOsDir, 'capabilities.json'))
  const caps = doc?.['capabilities'] && typeof doc['capabilities'] === 'object' ? (doc['capabilities'] as Record<string, unknown>) : null
  if (!caps) return []
  const out: { id: string; owner: string }[] = []
  for (const [id, val] of Object.entries(caps).toSorted(([a], [b]) => a.localeCompare(b))) {
    const owner = val && typeof val === 'object' ? (val as Record<string, unknown>)['owner'] : null
    if (typeof owner === 'string' && owner.trim()) out.push({ id, owner: owner.trim() })
  }
  return out
}

export function discoverEcosystem(
  homeDir: string = homedir(),
  projectsDir: string = join(homeDir, 'Projects'),
  stackRoot: string = ROOT,
  extraScanRoots: readonly string[] = [],
): EcosystemSnapshot {
  const stackPkg = safeReadJson(join(stackRoot, 'package.json'))
  const stackBins = stackPkg?.['bin'] && typeof stackPkg['bin'] === 'object'
    ? Object.keys(stackPkg['bin'] as Record<string, unknown>).filter((b) => b.startsWith('siso-')).toSorted()
    : []
  const agentStack = {
    path: tildePath(stackRoot, homeDir),
    version: typeof stackPkg?.['version'] === 'string' ? stackPkg['version'] : null,
    bins: stackBins,
    skills: listSubdirs(join(stackRoot, 'skills')),
    spellCount: listSubdirs(join(stackRoot, 'spells')).length,
  }
  const bedrockDir = join(projectsDir, 'siso-ecosystem')
  let bedrock: EcosystemSnapshot['bedrock'] = null
  if (existsSync(join(bedrockDir, 'package.json'))) {
    const bPkg = safeReadJson(join(bedrockDir, 'package.json'))
    const scripts = bPkg?.['scripts'] && typeof bPkg['scripts'] === 'object'
      ? Object.keys(bPkg['scripts'] as Record<string, unknown>).filter((s) => /^(verify|check|gates|ctx|next|ship|test)/.test(s)).toSorted()
      : []
    bedrock = { path: tildePath(bedrockDir, homeDir), version: typeof bPkg?.['version'] === 'string' ? bPkg['version'] : null, scripts }
  }
  const sisoOsDir = join(projectsDir, 'siso-os')
  const sisoOs = existsSync(sisoOsDir)
    ? {
        path: tildePath(sisoOsDir, homeDir),
        capabilities: extractCapabilities(sisoOsDir),
        hasCiRun: existsSync(join(sisoOsDir, 'bin/ci-run')),
        hasWarmCiCtl: existsSync(join(sisoOsDir, 'bin/siso-warm-ci-ctl')),
      }
    : null

  const seen = new Set<string>()
  const localCiRepos: RepoCiEntry[] = []
  const candidates = [...listSubdirs(projectsDir).map((n) => join(projectsDir, n)), ...extraScanRoots.map((r) => resolve(r))]
  for (const dir of candidates) {
    const real = resolve(dir)
    if (seen.has(real)) continue
    seen.add(real)
    const entry = inspectRepoCi(real, homeDir)
    if (entry) localCiRepos.push(entry)
  }
  return { bedrock, agentStack, sisoOs, localCiRepos }
}
