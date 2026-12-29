// git-read: read-only git access. Every call passes --no-optional-locks (no index refresh), turns fsmonitor and hooks
// off, keeps paths unquoted where git allows it, and never prompts. Nothing here writes to the repository; a tree is
// "checked out" by reading blobs (ls-tree + cat-file --batch) and writing them somewhere else.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gitGuard, safeRepoPath } from './git-guard-native.ts'
import { resolveNativeBinary } from './native-bin.api.ts'

export { safeRepoPath }

const GIT_SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=off', '-c', 'log.showSignature=false'] as const
export interface GitRun { readonly status: number; readonly out: Buffer; readonly err: string }

export function gitRead(repo: string, args: readonly string[], input?: string): GitRun {
  const r = spawnSync('git', ['-C', repo, ...GIT_SAFE, ...args], {
    maxBuffer: 1024 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    ...(input === undefined ? {} : { input }),
  })
  return { status: r.status ?? -1, out: r.stdout ?? Buffer.alloc(0), err: `${(r.stderr ?? Buffer.alloc(0)).toString('utf8')}${r.error ? r.error.message : ''}` }
}

/** A full 40/64-hex object id for `rev` (a commit), or null. `rev` must not look like an option. */
export function revParseCommit(repo: string, rev: string): string | null {
  if (!/^[A-Za-z0-9._/@{}^~-]+$/.test(rev) || rev.startsWith('-')) return null
  const r = gitRead(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  const sha = r.out.toString('utf8').trim()
  return r.status === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null
}

export interface TreeEntry { readonly mode: string; readonly type: string; readonly sha: string; readonly size: number; readonly path: string }

function lsTree(repo: string, rev: string): TreeEntry[] | null {
  const native = resolveNativeBinary('siso-git-guard')
  let out: Buffer
  if (native) {
    try { out = gitGuard(repo, { op: 'ls-tree', rev }, native) }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/git listing failed|invalid revision/.test(msg)) return null
      throw err
    }
  } else {
    const r = gitRead(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', rev])
    if (r.status !== 0) return null
    out = r.out
  }
  return out.toString('utf8').split('\0').filter((x) => x !== '').map((rec) => {
    const tab = rec.indexOf('\t')
    const [mode = '', type = '', sha = '', size = '0'] = rec.slice(0, tab).split(/\s+/)
    return { mode, type, sha, size: size === '-' ? 0 : Number(size), path: rec.slice(tab + 1) }
  })
}

function catBlobs(repo: string, shas: readonly string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  if (shas.length === 0) return out
  const native = resolveNativeBinary('siso-git-guard')
  const buf = native
    ? gitGuard(repo, { op: 'cat-batch', objects: shas }, native)
    : gitRead(repo, ['cat-file', '--batch'], `${shas.join('\n')}\n`).out
  let off = 0
  while (off < buf.length) {
    const nl = buf.indexOf(10, off)
    if (nl < 0) break
    const [sha = '', type = '', size = '0'] = buf.subarray(off, nl).toString('utf8').split(' ')
    if (type === 'missing') { off = nl + 1; continue }
    const n = Number(size)
    out.set(sha, buf.subarray(nl + 1, nl + 1 + n))
    off = nl + 1 + n + 1
  }
  return out
}

/** Write the tree of commit `rev` under `dest` (exec bits and symlinks kept, submodules skipped). Read-only on `repo`. */
export function checkoutTree(repo: string, rev: string, dest: string): { files: number; skipped: string[] } | null {
  const entries = lsTree(repo, rev)
  if (entries === null) return null
  const blobs = catBlobs(repo, [...new Set(entries.filter((e) => e.type === 'blob').map((e) => e.sha))])
  const skipped: string[] = []
  let files = 0
  for (const e of entries) {
    const body = blobs.get(e.sha)
    if (e.type !== 'blob' || body === undefined || !safeRepoPath(e.path)) { skipped.push(e.path); continue }
    const abs = join(dest, e.path)
    mkdirSync(dirname(abs), { recursive: true })
    if (e.mode === '120000') symlinkSync(body.toString('utf8'), abs)
    else {
      writeFileSync(abs, body, { flag: 'wx' })
      chmodSync(abs, e.mode === '100755' ? 0o755 : 0o644)
    }
    files++
  }
  return { files, skipped }
}
