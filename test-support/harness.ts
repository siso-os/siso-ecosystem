// Test helpers. Every temp dir is /tmp/bedrock-<label>-XXXXXX (os.tmpdir()), registered for removal with t.after, so a
// green or red run leaves nothing behind. Host tools a test needs are REQUIRED: a missing one fails the test by name
// (never a skip, never a degraded path).
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mapBounded } from '../packages/contract/contract.api.ts'
import { findOnPath } from '../packages/host/index.ts'

export const TMP_PREFIX = 'bedrock-'
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')


export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === undefined || value === null) throw new Error(`test expected ${what} to be present`)
  return value
}

export function makeTmp(t: TestContext, label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${TMP_PREFIX}${label}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Write files (strings verbatim, objects as pretty JSON) under dir, creating parents. */
export function put(dir: string, files: Readonly<Record<string, string | Readonly<Record<string, unknown>> | readonly unknown[]>>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`)
  }
}

/** An executable shell script at dir/name (a fake tool on PATH). */
export function fakeBin(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${script}\n`)
  chmodSync(p, 0o755)
  return p
}

export interface Ran { readonly status: number; readonly stdout: string; readonly stderr: string }
const wrap = (r: SpawnSyncReturns<string>): Ran => ({ status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr })

/** Run one of this kit's .ts scripts with node (type stripping), never inheriting the parent test context. */
export function runTs(script: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Ran {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  delete env['NODE_TEST_CONTEXT']
  return wrap(spawnSync(process.execPath, [join(ROOT, script), ...args], { encoding: 'utf8', cwd: opts.cwd ?? ROOT, env, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 << 20, ...(opts.input === undefined ? {} : { input: opts.input }) }))
}

export function git(repo: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

/** The path of a host tool the test needs; throws (test fails, never skips) when it is missing. */
export function requireTool(bin: string): string {
  const p = findOnPath(bin)
  if (p !== null) return p
  throw new Error(`${bin} is MISSING on this host and the test needs it: install it (there is no optional or degraded path)`)
}

/** Quint, read-only: $QUINT, else this repo's pinned devDependency, else PATH. */
export function findQuint(): string {
  const env = process.env['QUINT']
  if (env) return env
  const pinned = join(ROOT, 'node_modules', '.bin', 'quint')
  if (findOnPath(pinned) !== null) return pinned
  const onPath = findOnPath('quint')
  if (onPath !== null) return onPath
  throw new Error('quint is MISSING: set QUINT=, or run npm ci')
}

/**
 * A committed, clean snapshot of this kit's working tree at `dest` (tracked and untracked-not-ignored files; node_modules
 * linked and excluded). The stamped launcher refuses a dirty kit (re-audit #3, V05), so a test that stamps a repo from
 * a work tree with uncommitted edits stamps it from this snapshot instead: the kit it runs is exactly the code under test.
 */
export function cleanKitSnapshot(dest: string): string {
  const ls = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (ls.status !== 0) throw new Error(`git ls-files failed: ${ls.stderr}`)
  for (const rel of new Set(ls.stdout.split('\0').filter((p) => p !== ''))) {
    const src = join(ROOT, rel)
    if (!existsSync(src) || !lstatSync(src).isFile()) continue
    mkdirSync(dirname(join(dest, rel)), { recursive: true })
    copyFileSync(src, join(dest, rel))
    chmodSync(join(dest, rel), lstatSync(src).mode & 0o777)
  }
  symlinkSync(join(ROOT, 'node_modules'), join(dest, 'node_modules'), 'dir')
  git(dest, 'init', '-q')
  writeFileSync(join(dest, '.git', 'info', 'exclude'), 'node_modules\n')
  git(dest, 'add', '-A')
  git(dest, 'commit', '-q', '-m', 'kit snapshot')
  return dest
}

/** Loopback ports are picked from [PORT_FLOOR, PORT_FLOOR + PORT_SPAN): below every OS ephemeral range (Linux 32768+,
 *  macOS 49152+), so no listen(0) anywhere on the host can be handed one in the gap between the pick and the child's bind. */
export const PORT_FLOOR = 20_000
export const PORT_SPAN = 12_000
const pickedPorts = new Set<number>()
let portCursor = -1
const holdPort = (port: number): Promise<Server | null> => new Promise((done) => {
  const s = createServer()
  s.once('error', () => { done(null) })
  s.listen(port, '127.0.0.1', () => { done(s) })
})
const release = (s: Server): Promise<void> => new Promise((done) => { s.close(() => { done() }) })
/** Scan from the cursor until n ports are held, one port per step; a scan that finds too few lets go of what it held. */
const holdPorts = async (n: number, held: readonly Server[], scanned: number): Promise<readonly Server[]> => {
  if (held.length >= n) return held
  if (scanned >= PORT_SPAN) {
    await mapBounded(held, held.length, release)
    throw new Error(`no free loopback port in ${PORT_FLOOR}-${PORT_FLOOR + PORT_SPAN - 1}`)
  }
  const port = PORT_FLOOR + portCursor
  portCursor = (portCursor + 1) % PORT_SPAN
  const s = await (pickedPorts.has(port) ? null : holdPort(port))
  if (s !== null) pickedPorts.add(port)
  return holdPorts(n, s === null ? held : [...held, s], scanned + 1)
}
/** n distinct loopback ports a child process can bind once this returns. Each process scans from its own pid-derived
 *  offset (so concurrent test processes on one host start far apart); every port is bind-checked and all n are held
 *  until the last is picked; no port is handed out twice in one process. */
export async function loopbackPorts(n: number): Promise<number[]> {
  if (portCursor < 0) portCursor = (process.pid * 397) % PORT_SPAN
  const held = await holdPorts(n, [], 0)
  // Released even when reading an address throws: a listener left open would hold the test process up to its timeout.
  try { return held.map((s) => (s.address() as AddressInfo).port) } finally { await mapBounded(held, held.length, release) }
}
