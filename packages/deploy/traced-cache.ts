// traced-cache: a test verdict cached under the hash of every path the test actually looked at (Frontier-1, rank 1).
// Each command runs in the bwrap sandbox (no network, empty env, TZ=UTC) under ftrace.c, a seccomp-filtered ptrace
// tracer that wakes only on path syscalls. It records each file opened, directory listed, path stat'ed or exec'd, and
// each path found MISSING ("it was absent" is an input too). The key is sha256 over a salt (node version, arch, the
// tracer source, the command, TZ) and every traced input under the workspace: file bytes, directory listing, file type
// or "missing". Only a PASS is stored, as `go test` does: a red or flaky verdict always re-runs. A stored pass is served
// only while every recorded input still hashes the same, so one changed byte re-runs exactly the commands that read it.
// Measured on the M1 laptop (Frontier-1 receipt): a 21,421 ms gate answered in 64 ms when nothing a test read changed.
// Limits: /usr and the node install are outside the workspace and enter the key by version only, so pin the runner
// image; clock and randomness are not controlled, so a cached command must be deterministic.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseJson } from '../contract/contract.api.ts'
import { bwrapAvailable, runInSandbox } from './bwrap-sandbox.ts'

const FTRACE_SRC = join(import.meta.dirname, 'ftrace.c')
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex')

/** O opened, D opened as a directory, S stat/access/readlink, X exec'd. */
export type TraceKind = 'O' | 'D' | 'S' | 'X'
export interface TracedInput { readonly path: string; readonly kind: TraceKind }

/** ftrace output -> the inputs under `root`, as sorted posix paths relative to it. Paths outside the root are dropped. */
export function parseTrace(text: string, root: string): TracedInput[] {
  const base = resolve(root)
  const seen = new Map<string, TracedInput>()
  for (const line of text.split('\n')) {
    const kind = line[0]
    if (line[1] !== ' ' || (kind !== 'O' && kind !== 'D' && kind !== 'S' && kind !== 'X')) continue
    const abs = resolve(line.slice(2))
    const rel = relative(base, abs)
    if (rel.startsWith('..') || isAbsolute(rel)) continue
    const path = rel === '' ? '.' : rel.split(sep).join('/')
    seen.set(`${kind} ${path}`, { path, kind })
  }
  return [...seen.values()].toSorted((a, b) => (a.path === b.path ? (a.kind < b.kind ? -1 : 1) : a.path < b.path ? -1 : 1))
}

/** What a path looks like now: file bytes, a directory's listing (when it was opened) or its type, or missing. */
export function inputState(root: string, input: TracedInput): string {
  const abs = join(root, input.path)
  if (!existsSync(abs)) return 'missing'
  const st = statSync(abs)
  if (st.isFile()) return `file:${sha(readFileSync(abs))}`
  if (!st.isDirectory()) return 'other'
  if (input.kind === 'S' || input.kind === 'X') return 'dir'
  return `dir:${readdirSync(abs, { withFileTypes: true }).map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`).toSorted().join('\0')}`
}

export function inputsKey(root: string, salt: string, inputs: readonly TracedInput[]): string {
  return sha(`${salt}\n${inputs.map((i) => `${i.kind} ${i.path} ${inputState(root, i)}`).join('\n')}`)
}

/** Compiles ftrace.c once per source hash into `outDir`; returns the binary path. Throws when gcc fails. */
function buildFtrace(outDir: string): string {
  const src = readFileSync(FTRACE_SRC)
  const bin = join(outDir, sha(src).slice(0, 16), 'ftrace')
  if (existsSync(bin)) return bin
  mkdirSync(dirname(bin), { recursive: true })
  const r = spawnSync('gcc', ['-O2', '-Wall', '-o', bin, FTRACE_SRC], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`traced-cache: gcc failed: ${r.stderr || r.error?.message || 'unknown error'}`)
  return bin
}

export const tracedCacheAvailable = (): boolean => bwrapAvailable() && spawnSync('gcc', ['--version']).status === 0

export interface TracedCacheOptions {
  readonly root: string            // the workspace: the only writable bind and the only place inputs are hashed
  readonly store: string           // where passing verdicts are kept (one JSON per command)
  readonly ftraceDir?: string      // where the tracer is compiled; default <store>/ftrace
  readonly timeoutMs?: number
  readonly env?: Record<string, string>
}
export interface TracedRun {
  readonly cached: boolean; readonly ok: boolean; readonly code: number | null
  readonly inputs: number; readonly key: string; readonly stdout: string; readonly stderr: string
}
interface Entry { schema: 'siso.traced-cache/1'; cmd: string[]; inputs: TracedInput[]; key: string }

const saltOf = (cmd: readonly string[], env: Record<string, string>): string =>
  sha([process.version, process.arch, sha(readFileSync(FTRACE_SRC)), 'TZ=UTC', JSON.stringify(env), ...cmd].join('\0'))
const entryFile = (store: string, salt: string): string => join(store, `${salt.slice(0, 32)}.json`)

function readEntry(file: string): Entry | null {
  if (!existsSync(file)) return null
  const raw = parseJson(readFileSync(file, 'utf8'))
  if (typeof raw !== 'object' || raw === null || !('schema' in raw) || raw.schema !== 'siso.traced-cache/1') return null
  return raw as Entry
}

/** A stored pass whose every recorded input still hashes the same, or null (a miss). Runs nothing. */
export function lookup(cmd: readonly string[], opts: TracedCacheOptions): { key: string; inputs: number } | null {
  const salt = saltOf(cmd, opts.env ?? {})
  const e = readEntry(entryFile(opts.store, salt))
  if (!e) return null
  const key = inputsKey(opts.root, salt, e.inputs)
  return key === e.key ? { key, inputs: e.inputs.length } : null
}

/** Serve a stored pass, or run the command traced in the sandbox and store its inputs when it passes. */
export async function runTraced(cmd: readonly string[], opts: TracedCacheOptions): Promise<TracedRun> {
  const hit = lookup(cmd, opts)
  if (hit) return { cached: true, ok: true, code: 0, inputs: hit.inputs, key: hit.key, stdout: '', stderr: '' }
  const env = opts.env ?? {}
  const salt = saltOf(cmd, env)
  const ftrace = buildFtrace(opts.ftraceDir ?? join(opts.store, 'ftrace'))
  const traceDir = mkdtempSync(join(process.env['XDG_RUNTIME_DIR'] ?? tmpdir(), 'siso-trace-'))
  try {
    const traceFile = join(traceDir, 'trace.txt')
    const r = await runInSandbox({ scratch: opts.root, cmd: [ftrace, traceFile, ...cmd], roBinds: [dirname(ftrace)], rwBinds: [traceDir], env, timeoutMs: opts.timeoutMs ?? 60_000, allowTrace: true })
    const ok = r.code === 0 && !r.timedOut
    const inputs = existsSync(traceFile) ? parseTrace(readFileSync(traceFile, 'utf8'), opts.root) : []
    const key = inputsKey(opts.root, salt, inputs)
    if (ok && inputs.length > 0) {
      mkdirSync(opts.store, { recursive: true })
      const entry: Entry = { schema: 'siso.traced-cache/1', cmd: [...cmd], inputs, key }
      writeFileSync(entryFile(opts.store, salt), `${JSON.stringify(entry)}\n`)
    }
    return { cached: false, ok, code: r.code, inputs: inputs.length, key, stdout: r.stdout, stderr: r.stderr }
  } finally { rmSync(traceDir, { recursive: true, force: true }) }
}
