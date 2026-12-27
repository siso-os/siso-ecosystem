// kept-run: what a checker said of files that nobody changed. Its answer hangs on its own program, its words, a few names of the environment
// and what it reads, so with all of that the same it is not started again. The caller names what it reads: a folder counts with everything
// in it, a file that is not there counts as not there. When one of them cannot be named, there is no key and the program runs.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { isRecord, mayAskMemory, parseJson, sha256, writeFileWhole } from '../contract/contract.api.ts'
import { findOnPath, programId } from './tool-probe.ts'

export interface Said { readonly status: number | null; readonly stdout: string; readonly stderr: string }
export interface Asked {
  readonly bin: string | null; readonly args: readonly string[]; readonly cwd: string; readonly env: NodeJS.ProcessEnv
  /** Files and folders it reads, whole paths: also the settings it would find if they were there. */
  readonly reads: readonly string[]
  /** Programs it starts when they are on the PATH, and the names in the environment that it listens to. */
  readonly starts?: readonly string[]; readonly hears: RegExp
}
export interface Kept { readonly said: Said | null; readonly keep: (said: Said) => boolean }

const DAYS = 14
const nothing: Kept = { said: null, keep: () => false } // no key: the program runs each time

/** Every file under `dir`: its path and what `of` says of it. Null when a folder in it is a link: that may lead anywhere. */
function under(dir: string, of: (path: string) => string): string[] | null {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      const deeper = under(p, of)
      if (deeper === null) return null
      out.push(...deeper)
    } else if (statSync(p, { throwIfNoEntry: false })?.isDirectory()) return null
    else out.push(`${p}\0${of(p)}`)
  }
  return out.toSorted() // each folder has its own order
}
const stamp = (p: string): string => {
  const s = lstatSync(p, { bigint: true })
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(' ')
}
const bytes = (p: string): string => (existsSync(p) ? sha256(readFileSync(p)) : 'none')

/** What names a program: its file, or for a script of a package every file of that package and the node that runs it. Else null. */
function identity(path: string, env: NodeJS.ProcessEnv): string | null {
  const own = programId(path)
  if (own !== null) return own
  const real = realpathSync.native(path)
  for (let d = dirname(real); d !== dirname(d); d = dirname(d)) {
    if (!/\/node_modules\/(?:@[^/]+\/)?[^/]+$/.test(d) || !existsSync(join(d, 'package.json'))) continue
    const node = findOnPath('node', env['PATH'] ?? ''), runs = node === null ? null : programId(node), files = under(d, stamp)
    return runs === null || files === null ? null : sha256(JSON.stringify([runs, real, files]))
  }
  return null
}

function keyOf(a: Asked): string | null {
  const program = a.bin === null ? null : identity(a.bin, a.env)
  if (program === null) return null
  const started = (a.starts ?? []).map((name) => { const p = findOnPath(name, a.env['PATH'] ?? ''); return p === null ? 'none' : identity(p, a.env) })
  if (started.includes(null)) return null
  const cwd = resolve(a.cwd), cwdSlash = cwd === '/' ? '/' : `${cwd}/`
  const absentAncestors = new Set<string>()
  const read: (string | null)[] = []
  for (const p of a.reads) {
    const abs = resolve(p), ls = lstatSync(abs, { throwIfNoEntry: false })
    const parent = dirname(abs), parentSlash = parent === '/' ? '/' : `${parent}/`
    // An absent entry directly in a strict ancestor of cwd carries no path identity across ephemeral checkouts;
    // any entry that exists (including a dangling symlink) keeps its real path and content hash so it fails closed.
    if (ls === undefined && abs !== cwd && parent !== abs && cwd !== parent && cwd.startsWith(parentSlash)) {
      absentAncestors.add(`../${basename(abs)}\0none`)
      continue
    }
    const s = ls?.isSymbolicLink() ? statSync(abs, { throwIfNoEntry: false }) : ls
    const all = s?.isDirectory() ? under(abs, bytes) : [`${abs}\0${bytes(abs)}`]
    if (all === null) { read.push(null); break }
    for (const x of all) read.push(x.startsWith(cwdSlash) ? (cwd === '/' ? x : x.slice(cwd.length)) : x)
  }
  if (read.includes(null)) return null
  if (absentAncestors.size > 0) read.push(...[...absentAncestors].toSorted())
  const heard = Object.entries(a.env).filter(([k]) => a.hears.test(k)).map(([k, v]) => `${k}=${v ?? ''}`).toSorted()
  return sha256(JSON.stringify([program, started, a.args, read, heard]))
}

function readSaid(file: string): Said | null {
  try {
    const v = parseJson(String(readFileSync(file)))
    return isRecord(v) && typeof v['status'] === 'number' && typeof v['stdout'] === 'string' && typeof v['stderr'] === 'string'
      ? { status: v['status'], stdout: v['stdout'], stderr: v['stderr'] } : null
  } catch { return null }
}

/** The answer it gave to the same question before, and how to keep the one it gives now. Keep only an answer that says it did its work. */
export function keptRun(a: Asked): Kept {
  if (!mayAskMemory(a.env) || a.env['SISO_GATES_NO_CACHE'] === '1' || a.env['SISO_DOCTOR_NO_CACHE'] === '1') return nothing
  let key: string | null
  try { key = keyOf(a) } catch { return nothing } // something it reads cannot be read by us: let the program say so
  if (key === null) return nothing
  const dir = join(a.env['XDG_CACHE_HOME'] || join(a.env['HOME'] || homedir(), '.cache'), 'siso', 'kept-runs'), file = join(dir, `${key}.json`)
  return {
    said: readSaid(file),
    keep: (said) => {
      // Read again: what changed while it ran was perhaps not what it saw. An answer that names this folder holds in no other.
      if (said.status === null || `${said.stdout}${said.stderr}`.includes(a.cwd) || keyOf(a) !== key) return false
      try {
        mkdirSync(dir, { recursive: true })
        const old = Date.now() - DAYS * 86_400_000
        for (const n of readdirSync(dir)) if ((statSync(join(dir, n), { throwIfNoEntry: false })?.mtimeMs ?? old) < old) unlinkSync(join(dir, n))
        writeFileWhole(file, JSON.stringify({ status: said.status, stdout: said.stdout, stderr: said.stderr }))
        return true
      } catch { return false } // it runs again next time
    },
  }
}

/** `names` in `dir` and in every folder above it: where a program looks for its settings. */
export function upwards(dir: string, names: readonly string[]): string[] {
  const out = names.map((n) => join(dir, n))
  return dirname(dir) === dir ? out : [...out, ...upwards(dirname(dir), names)]
}
