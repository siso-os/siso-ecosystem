// A planted mistake can start processes without end: a file that starts itself twice, with the check that ends it taken away, doubles until the
// machine no longer answers, long before a time limit. Or it takes memory without end: 6 GB in 2 s. So every run is counted a few times a
// second, with all it started, and ended above a ceiling. One look serves all runs of this process. Behind bubblewrap the kernel also refuses
// what grows between two looks: a start at twice the ceiling, by that wall's own count (Linux 5.14 on), so a busy machine changes nothing, and
// more than DATA_BYTES to one process. macOS counts everything the user runs, so there the limit is what runs now and MAC_ROOM more, and what is
// refused is no verdict. It has no limit on memory: there the look is alone.
import { execFile, execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

/** A process as a look sees it. `born` tells it from a later one with the same number; `tasks` are its threads (1 where not known). */
export interface Seen {
  readonly pid: number; readonly parent: number; readonly group: number; readonly tasks: number; readonly bytes: number; readonly born: string
}
export interface Crowd { readonly processes: number; readonly tasks: number; readonly bytes: number }
export type Ceiling = Crowd
/** What a run was ended for: it started processes without end, or took memory without end. */
export type Over = 'crowded' | 'bloated'

const LOOK_MS = 200
/** On 25 Dec 2026 the median of 427 test files had 3 processes and 14 threads at once, and the busiest 77 and 479, on GitHub's machines and on our
 *  own box alike. Not wider: 150 Nodes of 50 MB already fill half of a 16 GB machine. A change whose own tests start many gets more. */
export const CEILING: Ceiling = { processes: 150, tasks: 1500, bytes: 3e9 }
/** What a run may reach: the ceiling, or four times what the same tests reach together with no mistake in them. */
export const ceilingOver = (clean: Crowd): Ceiling =>
  ({ processes: Math.max(CEILING.processes, clean.processes * 4), tasks: Math.max(CEILING.tasks, clean.tasks * 4),
    bytes: Math.max(CEILING.bytes, clean.bytes * 4) })

const PAGE = 4096
/** `/proc/<pid>/stat`: the name may hold anything, so the fields count from its last bracket. */
export function fromStat(pid: number, stat: string): Seen {
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return { pid, parent: Number(f[1]), group: Number(f[2]), tasks: Number(f[17]), bytes: Number(f[21]) * PAGE, born: f[19] ?? '' }
}
const fromProc = (): Seen[] => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).flatMap((d) => {
  try { return [fromStat(Number(d), readFileSync(`/proc/${d}/stat`, 'latin1'))] } catch { return [] } // it ended meanwhile
})
export const fromPs = (out: string): Seen[] => out.split('\n').flatMap((l) => {
  const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(l)
  return m === null ? [] : [{ pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), tasks: 1, bytes: Number(m[4]) * 1024, born: m[5] ?? '' }]
})
/** Every process of the machine; null when none could be read this time. */
export const everyProcess = (): Promise<readonly Seen[] | null> => (process.platform === 'linux' ? Promise.resolve(fromProc())
  : new Promise((done) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,rss=,lstart='], { maxBuffer: 1 << 24, env: { LC_ALL: 'C' } }, (e, out) => { done(e ? null : fromPs(out)) })
  }))

/** Of all processes, the ones a run started: those known before that still live, and whatever these started or share a group with. Known
 *  ones stay known when their parent has ended, which is all that ties a process in a group of its own to the run. */
export function ofRun(all: readonly Seen[], root: number, known: ReadonlyMap<number, string>): Map<number, Seen> {
  const mine = new Map(all.filter((p) => p.pid === root || known.get(p.pid) === p.born).map((p) => [p.pid, p]))
  const groups = new Set([root, ...[...mine.values()].filter((p) => p.group === p.pid).map((p) => p.pid)])
  for (let before = -1; before !== mine.size;) {
    before = mine.size
    for (const p of all) {
      if (mine.has(p.pid) || !(mine.has(p.parent) || groups.has(p.group))) continue
      mine.set(p.pid, p)
      if (p.group === p.pid) groups.add(p.pid)
    }
  }
  return mine
}

const MAC_ROOM = 1000
/** `argv` with a limit on what it may start, for macOS. It binds this run alone: others can still start theirs. */
export function macLimit(argv: readonly string[], now = execFileSync('/bin/ps', ['-xo', 'pid='], { encoding: 'utf8' }).split('\n').length): readonly string[] {
  return ['/bin/sh', '-c', 'ulimit -S -u "$0" 2>/dev/null; exec "$@"', String(now + MAC_ROOM), ...argv]
}

/** False when it had ended already. */
const signal = (pid: number, name: 'SIGSTOP' | 'SIGKILL'): boolean => { try { return process.kill(pid, name) } catch { return false } }
/** End a run that grows: stop all of it first, for what is stopped starts nothing, until a look finds no new one; then kill. */
export async function endAll(root: number, known: Map<number, string>, look = everyProcess, send = signal): Promise<void> {
  const stopped = new Set<string>()
  for (let round = 0, fresh = 1; fresh > 0 && round < 50; round++) {
    const mine = ofRun(await look() ?? [], root, known)
    fresh = 0
    for (const p of mine.values()) {
      known.set(p.pid, p.born)
      if (stopped.has(`${p.pid} ${p.born}`)) continue
      stopped.add(`${p.pid} ${p.born}`); send(p.pid, 'SIGSTOP'); fresh++
    }
  }
  for (const p of ofRun(await look() ?? [], root, known).values()) send(p.pid, 'SIGKILL')
}

interface Watch {
  readonly root: number; readonly ceiling: Ceiling | null; readonly known: Map<number, string>; readonly end: () => void
  most: Crowd; over: Over | null
}
const watches = new Set<Watch>()
let timer: NodeJS.Timeout | null = null
async function lookOnce(): Promise<void> {
  const all = await everyProcess()
  if (all !== null) for (const w of watches) {
    if (w.over !== null) continue
    const mine = [...ofRun(all, w.root, w.known).values()], sum = (of: 'tasks' | 'bytes'): number => mine.reduce((n, p) => n + p[of], 0)
    const now = { processes: mine.length, tasks: sum('tasks'), bytes: sum('bytes') }, { most, ceiling } = w
    w.known.clear()
    for (const p of mine) w.known.set(p.pid, p.born)
    w.most = { processes: Math.max(most.processes, now.processes), tasks: Math.max(most.tasks, now.tasks), bytes: Math.max(most.bytes, now.bytes) }
    w.over = ceiling === null ? null : now.processes > ceiling.processes || now.tasks > ceiling.tasks ? 'crowded' : now.bytes > ceiling.bytes ? 'bloated' : null
    if (w.over !== null) void endAll(w.root, w.known).finally(w.end)
  }
  timer = watches.size === 0 ? null : setTimeout(() => { void lookOnce() }, LOOK_MS)
}

/** Watch what `root`, a group leader, starts. Above the ceiling all of it is ended, then `end` is called. `stop` says how many there were
 *  at most, and whether it went over. */
export function watch(root: number, ceiling: Ceiling | null, end: () => void): { readonly stop: () => { readonly most: Crowd; readonly over: Over | null } } {
  const w: Watch = { root, ceiling, known: new Map(), most: { processes: 1, tasks: 1, bytes: 0 }, over: null, end }
  watches.add(w)
  timer ??= setTimeout(() => { void lookOnce() }, LOOK_MS / 4)
  return { stop: () => { watches.delete(w); return { most: w.most, over: w.over } } }
}

/** Red because the machine gave it no process, not because of what it tests: no verdict on the mistake. */
export const refused = (r: { readonly code: number | null; readonly tail: string }): boolean =>
  r.code !== 0 && /\bEAGAIN\b|fork: .*Resource temporarily unavailable/.test(r.tail)

/** What one process may write to in memory, on Linux and behind the wall (`prlimit --data`), for what grows from nothing to this between two
 *  looks. Do not make it tighter: it counts what is reserved, used or not. With 4 GB two test files were red three times out of three on
 *  25 Dec 2026, and green with 10 GB and with no limit (run 51710095936): packages/lint/kept-knip.test.ts, for siso-knip.ts reserves 8.0 GB
 *  and uses 89 MB, and packages/ui-verify/ui-gate.test.ts, where Chrome never answers. What a run really uses is held by the ceiling's
 *  own 3 GB, or four times its baseline. */
export const DATA_BYTES = 10_000_000_000
const OUT_OF_MEMORY = /Failed to allocate memory|Array buffer allocation failed|heap out of memory|\bENOMEM\b|Cannot allocate memory|\bMemoryError\b/
/** Memory ran out, in the words of Node, V8, Python and the C library: a red run that says so is `bloated`, not an ordinary kill. */
export const outOfMemory = (said: string): boolean => OUT_OF_MEMORY.test(said)
