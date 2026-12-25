// A planted mistake can delete whatever the code it is planted in can delete: on 25 Dec 2026 one emptied its runner's /tmp, and a line further on
// it would have been `/`. So its tests run behind a wall: they write to their own copy and to folders of their own for temp files, caches and
// settings, and signal nobody outside. The rest of the disk is read-only. Linux: bubblewrap, where the temp folder is also /tmp. macOS:
// sandbox-exec, where a test that writes to a literal /tmp is refused. The unmutated baseline runs behind the same wall, so a test the wall
// breaks is a red baseline and never a caught mistake. This is against accidents: the network stays open, and everything can still be read.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeCopy } from '../truth/index.ts'
import { DATA_BYTES, macLimit } from './mutant-ceiling.ts'

/** `outer`: this process is behind such a wall itself (the tool's own tests, measured), and what it starts is too. */
type WallKind = 'bubblewrap' | 'sandbox-exec' | 'outer' | 'none'
export interface Walled { readonly argv: readonly string[]; readonly env: NodeJS.ProcessEnv }
const BEHIND = 'SISO_MUTANT_WALL', TOOL = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PROFILE = (own: number): string => ['(version 1)(allow default)(deny file-write*)(deny signal)(allow signal (target same-sandbox))',
  '(allow file-write* (subpath "/dev")', ...Array.from({ length: own }, (_, i) => `(subpath (param "OWN${i}"))`), ')'].join('')

/** The command that runs `argv` in `cwd` with only `own` writable; `read` are paths it needs that a private /tmp would hide. With `tasks` the
 *  kernel starts no more than that many processes and threads in it: bubblewrap's own user namespace has a count of its own (macOS: macLimit). */
export function behind(kind: WallKind, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, tmp: string, own: readonly string[],
  read: readonly string[], tasks: number | null = null): Walled {
  const real = (p: string): string => realpathSync(p), mine = own.map(real), at = real(tmp)
  if (kind === 'sandbox-exec') {
    return { argv: ['sandbox-exec', ...[at, ...mine].flatMap((p, i) => ['-D', `OWN${i}=${p}`]), '-p', PROFILE(mine.length + 1),
      ...(tasks === null ? argv : macLimit(argv))],
      env: { ...env, TMPDIR: at, [BEHIND]: kind } }
  }
  if (kind !== 'bubblewrap') return { argv, env: { ...env, TMPDIR: at } }
  const hidden = [...new Set([...read.filter((p) => existsSync(p)).map(real), real(cwd)])].filter((p) => p.startsWith('/tmp/') && !mine.includes(p))
  return { argv: ['bwrap', '--die-with-parent', '--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--bind', at, '/tmp', ...hidden.toSorted().flatMap((p) => ['--ro-bind', p, p]), ...mine.flatMap((p) => ['--bind', p, p]),
    '--chdir', real(cwd), '--', 'prlimit', `--data=${DATA_BYTES}`, ...(tasks === null ? [] : [`--nproc=${tasks}`]), ...argv],
  env: { ...env, TMPDIR: '/tmp', [BEHIND]: kind } }
}

/** Does a wall of this kind stand here: a write beside its folder is refused and one inside is not. */
function stands(kind: WallKind): boolean {
  const top = mkdtempSync(join(tmpdir(), 'siso-dm-try-'))
  try {
    const own = mkdtempSync(join(top, 'own-')), tmp = mkdtempSync(join(top, 'tmp-')), beside = mkdtempSync(join(top, 'beside-'))
    const sh = `: > '${own}/in' && : > "$TMPDIR/in" && : > /dev/null && ! ( : > '${beside}/out' ) 2> /dev/null`
    const w = behind(kind, ['/bin/sh', '-c', sh], own, process.env, tmp, [own], [beside]), [cmd = '', ...args] = w.argv
    const r = spawnSync(cmd, args, { env: w.env, cwd: own, stdio: 'ignore', timeout: 20_000 })
    return r.status === 0 && existsSync(join(own, 'in')) && !existsSync(join(beside, 'out'))
  } finally { rmSync(top, { recursive: true, force: true }) }
}
/** Behind a wall already: it said so, and a new folder in the home folder is refused. */
const inside = (env: NodeJS.ProcessEnv): boolean => {
  if (env[BEHIND] === undefined) return false
  try { rmSync(mkdtempSync(join(homedir(), '.siso-dm-try-')), { recursive: true }); return false } catch { return true }
}

const known = new Map<string, WallKind>()
/** The wall of this machine. Without one, only a hosted runner may go on, for it is thrown away after the job; null anywhere else. */
export function findWall(env: NodeJS.ProcessEnv, tries: (kind: WallKind) => boolean = stands, platform = process.platform): WallKind | null {
  const own: WallKind = platform === 'darwin' ? 'sandbox-exec' : 'bubblewrap'
  const found = (tries === stands ? known.get(platform) : undefined) ?? (tries(own) ? own : inside(env) ? 'outer' : 'none')
  if (tries === stands) known.set(platform, found)
  return found !== 'none' || env['RUNNER_ENVIRONMENT'] === 'github-hosted' ? found : null
}
export const NO_WALL = 'no wall can be put up here (Linux: bubblewrap with user namespaces; macOS: sandbox-exec), and a planted mistake can delete '
  + 'whatever its code can delete. Nothing was run: measure on a GitHub-hosted runner or install bubblewrap'

/** What a finished run says when the wall, not the tests, ended it: no verdict on the mistake. */
export const wallFailed = (r: { readonly code: number | null; readonly tail: string }): boolean => r.code !== 0 && /^(?:bwrap|sandbox-exec): /.test(r.tail)

/** The cache folder of a measurement ($XDG_CACHE_HOME, for the home folder's own is read-only): the baseline fills it, and every run after that
 *  gets a copy, so what a mistake leaves in a cache is read by no other run. */
export interface Cache { readonly dir: string; filled: boolean }

/** Run `go` behind the wall with a temp folder, a cache and settings that are gone afterwards. */
export async function walled<R>(kind: WallKind, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, own: readonly string[],
  read: readonly string[], kept: Cache, go: (w: Walled) => Promise<R>, tasks: number | null = null): Promise<R> {
  const top = mkdtempSync(join(tmpdir(), 'siso-dm-')), tmp = join(top, 'tmp'), config = join(top, 'config')
  const cache = kept.filled ? join(top, 'cache') : kept.dir
  try {
    mkdirSync(tmp); mkdirSync(config)
    if (kept.filled) await cp(kept.dir, cache, { recursive: true })
    // Chrome, for one, ends at once when it cannot write among its settings.
    const w = { ...env, XDG_CACHE_HOME: realpathSync(cache), XDG_CONFIG_HOME: realpathSync(config) }
    return await go(behind(kind, argv, cwd, w, tmp, [...own, cache, config], [...read, TOOL, dirname(process.execPath)], tasks))
  } finally { removeCopy(top) }
}
/** Are the files of a copy all there? A mistake that deleted some must not be judged against by the next one. */
export const allThere = (tree: string, files: readonly string[]): boolean => files.every((f) => existsSync(join(tree, f)))

export const WALL_RULE = 'Behind the wall a test writes only to its own copy, its temp folder, $XDG_CACHE_HOME and $XDG_CONFIG_HOME. Give it a '
  + 'folder or a HOME of its own there. A Mac also refuses a literal /tmp, which Linux gives it: there, run this on Linux (box-run-here -- <command>)'
interface Ran { readonly code: number | null; readonly timedOut: boolean; readonly tail: string; readonly failure?: string; readonly why?: string }
type Said = 'green' | 'the wall breaks it' | 'red without the wall too' | 'green the second time'
export interface Behind { readonly file: string; readonly said: Said; readonly why: string }
/** Red behind the wall is the wall's only when it is so twice, and green without it. That run comes last: what it writes outside can turn a
 *  later one behind the wall green. */
export async function judge(file: string, on: () => Promise<Ran>, off: () => Promise<Ran>): Promise<Behind> {
  const first = await on(), whyOf = (r: Ran): string => `${r.failure ?? (r.timedOut ? 'timed out' : '')}\n${r.why || r.tail.slice(-600)}`
  if (first.code === 0) return { file, said: 'green', why: '' }
  const again = await on()
  if (again.code === 0) return { file, said: 'green the second time', why: whyOf(first) }
  const free = await off()
  if (free.code !== 0) return { file, said: 'red without the wall too', why: free.failure ?? '' }
  return { file, said: 'the wall breaks it', why: whyOf(again) }
}
