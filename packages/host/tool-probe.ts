// tool-probe: is an external tool really usable here? A doctor never reports green for a tool it could not run.
//   INSTALLED  an executable is on PATH and `<bin> <versionArgs>` exited 0 (its first output line is the version)
//   MISSING    no executable of that name on PATH
//   BROKEN     a file is on PATH but does not run: a version-manager shim with no version set, a wrong-arch binary,
//              a dangling symlink, a non-zero exit or a timeout
import { spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export type ToolStatus = 'INSTALLED' | 'MISSING' | 'BROKEN'
export interface ToolProbe { readonly tool: string; readonly status: ToolStatus; readonly path: string | null; readonly version: string | null; readonly detail: string }

const executable = (p: string): boolean => {
  try { accessSync(p, constants.X_OK); return statSync(p).isFile() } catch { return false }
}

/** What names one program file for as long as nobody writes to it. Null for a script: its answer may hang on the environment. */
export function programId(path: string): string | null {
  const head = Buffer.alloc(2)
  try {
    const fd = openSync(path, 'r')
    try { readSync(fd, head) } finally { closeSync(fd) }
    const s = statSync(path, { bigint: true })
    return head.toString('latin1') === '#!' ? null : [path, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('\0')
  } catch { return null }
}

/** What a program answered before in this process, else what it answers now. An answer of undefined is not kept. */
export function askOnce<T>(memory: Map<string, T>, path: string | null, ask: () => T): T {
  const id = path === null ? null : programId(path)
  if (id === null) return ask()
  const said = memory.get(id) ?? ask()
  if (said !== undefined) memory.set(id, said)
  return said
}

/** The programs that ran: gitleaks needs 0.3 s for `--version`, and siso-check asks each time it makes its list of steps. */
const working = new Map<string, true | undefined>()

/** The first executable `bin` on `pathEnv` (or `bin` itself when it is a path), else null. */
export function findOnPath(bin: string, pathEnv: string = process.env['PATH'] ?? ''): string | null {
  if (bin.includes('/')) return isAbsolute(bin) && executable(bin) ? bin : null
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === '') continue
    const p = join(dir, bin)
    if (executable(p)) return p
  }
  return null
}

export interface ProbeOptions { readonly versionArgs?: readonly string[]; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number }

export function probeTool(bin: string, opts: ProbeOptions = {}): ToolProbe {
  const env = opts.env ?? process.env
  const path = findOnPath(bin, env['PATH'] ?? '')
  if (path === null) return { tool: bin, status: 'MISSING', path: null, version: null, detail: `${bin} is not on PATH` }
  const r = spawnSync(path, [...(opts.versionArgs ?? ['--version'])], { encoding: 'utf8', env, timeout: opts.timeoutMs ?? 10_000 })
  const firstLine = (s: string | null | undefined): string => (s ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : `exit ${r.status ?? 'signal'}: ${firstLine(r.stderr) || firstLine(r.stdout)}`
    return { tool: bin, status: 'BROKEN', path, version: null, detail: `${path} does not run (${why.slice(0, 160)})` }
  }
  const version = firstLine(r.stdout) || firstLine(r.stderr)
  return { tool: bin, status: 'INSTALLED', path, version, detail: version }
}

export const formatProbe = (p: ToolProbe): string => `${p.tool.padEnd(16)} ${p.status.padEnd(9)} ${p.status === 'INSTALLED' ? p.version ?? '' : p.detail}`

/** Where a version manager (mise) keeps installs of one tool: the dir under ~/.local/share/mise/installs and the
 *  binary's path inside one version dir. */
export interface MiseInstall { readonly dir: string; readonly inner: (version: string) => string }

/**
 * The first WORKING binary (`--version` exits 0): $envVar, a PATH entry that is not a mise shim (an inactive shim exits
 * non-zero with no version set), then the newest mise install. Null when none runs: callers fail closed on null.
 */
export function findHostTool(bin: string, envVar: string, mise: MiseInstall | null, env: NodeJS.ProcessEnv = process.env, home = env['HOME'] ?? ''): string | null {
  const runs = (p: string): true | undefined => spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 10_000 }).status === 0 || undefined
  const works = (p: string): boolean => executable(p) && askOnce(working, p, () => runs(p)) === true
  const fromEnv = env[envVar]
  if (fromEnv && works(fromEnv)) return fromEnv
  for (const dir of (env['PATH'] ?? '').split(delimiter)) if (dir && !dir.includes('mise/shims') && works(join(dir, bin))) return join(dir, bin)
  if (mise === null || home === '') return null
  const root = join(home, '.local/share/mise/installs', mise.dir)
  const versions = existsSync(root) ? readdirSync(root).filter((d) => /^\d+\.\d+\.\d+$/.test(d)).toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true })) : []
  return versions.map((v) => join(root, v, mise.inner(v))).find(works) ?? null
}
