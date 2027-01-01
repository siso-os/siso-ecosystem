// What landed on the word of its pull request's run (measured-once.ts) is measured on main afterwards, and nobody waits for it: landed-mutants.yml,
// six machines, each with its share of every landing. Each run hands the next the commits that are done. What is under the bar is told once, in
// one issue: a commit does not change, so to measure it again says the same. So does a baseline that every machine finds red by the same test at the
// landed commit: told there with its reason, and done. Anything else that could not be measured stays due and turns the run red. What ran
// out of time would do so again: #769 took 20 minutes of all six machines, for nothing. The next run draws a quarter of its lines, and says less.
import { existsSync, globSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts'
import type { Ask } from '../host/index.ts'
import { CAUGHT, type CliIo, LARGEST, type MutantResult, type Report } from './diff-mutants.ts'
import { git, listIn, stoodFor, type Stood } from './measured-once.ts'
import { mergeShares } from './mutant-shares.ts'

const BACK = 100, BAR = 80
/** What a share writes when its time was up (landed-mutants.yml), and as few lines as a landing is measured by. */
const LATE = 'out of time', FEWEST = 25
/** What a share writes, with the failing test, when the tests of the landed commit are red before any line is broken. */
const RED = 'red baseline: '
/** So many lines of a landing stand in the issue; told.json, which the run keeps, has them all. */
const SHOWN = 25

/** The commits of main that landed without the queue's measuring and have not been measured since, the oldest first.
 *  One that the queue measured goes into `done`, so that nobody asks GitHub about it again. */
export async function due(repo: string, done: Set<string>, ask: Ask): Promise<readonly Stood[]> {
  const log = (git(repo, 'log', '--first-parent', '--reverse', '--format=%H %s', `-${BACK}`, 'HEAD') ?? '').split('\n').filter(Boolean)
  const must = async (path: string, key: string): Promise<readonly Record<string, unknown>[]> => {
    const all = listIn(await ask(path), key)
    if (all === null) throw new Error(`GitHub gives no answer to ${path}`)
    return all
  }
  const found = await mapBounded(log, 8, async (l): Promise<Stood | null> => {
    const sha = l.slice(0, 40), title = l.slice(41)
    if (done.has(sha)) return null
    // It may still be running: `certified` alone lets a change land.
    const [run] = await must(`actions/workflows/verify.yml/runs?event=merge_group&head_sha=${sha}`, 'workflow_runs')
    if (run === undefined) return null
    const jobs = await must(`actions/runs/${String(run['id'])}/jobs?per_page=100`, 'jobs')
    const queue = jobs.filter((j) => /^queue-mutants\b/.test(String(j['name'])))
    if (!queue.some((j) => j['conclusion'] === 'skipped')) {
      if (run['conclusion'] === 'success' && queue.length > 0 && queue.every((j) => j['conclusion'] === 'success')) done.add(sha)
      return null
    }
    const stood = await stoodFor(null, sha, title, ask)
    return typeof stood === 'string' ? { sha, number: Number(/\(#(\d+)\)$/.exec(title)?.[1] ?? 0), head: '', run: 0 } : stood
  })
  return found.filter((f) => f !== null)
}

/** One landing as the summary tells it, and as an issue when there is a `body`. */
export interface Told {
  readonly sha: string; readonly state: 'success' | 'failure' | 'error'
  readonly description: string; readonly title: string; readonly body: string; readonly unnoticed?: readonly string[]
}

/** Each mutant under a name that a moved line keeps. */
function byText(r: Report): Map<string, MutantResult> {
  const seen = new Map<string, number>()
  return new Map(r.mutants.map((m) => {
    const text = JSON.stringify([m.file, m.original, m.mutated]), nth = (seen.get(text) ?? 0) + 1
    seen.set(text, nth)
    return [`${text}${nth}`, m]
  }))
}
const line = (m: MutantResult): string =>
  `- \`${m.file}:${m.line}\` ${m.status}: \`${m.mutated.trim().replaceAll('`', "'").slice(0, 160) || '(line deleted)'}\``

/** The test that all machines of a landing found red at its commit; none when one measured, broke otherwise or names another. */
function redBy(at: string): string | undefined {
  const notes = globSync('*-of-*.failed', { cwd: at }), said = new Set(notes.map((f) => readFileSync(join(at, f), 'utf8').trim()))
  const count = Number(/-of-(\d+)\./.exec(notes[0] ?? '')?.[1]), [one = ''] = said
  return notes.length === count && said.size === 1 && one.startsWith(RED) ? one.slice(RED.length) : undefined
}

/** What main's own measuring says of one landing, beside what its pull request saw. */
export function tell(landed: Stood, main: readonly string[], request: readonly string[], red?: string): Told & { readonly differ: readonly string[] } {
  const { sha, number } = landed, title = `The mutants of #${number} on main`, whole = mergeShares(main, BAR), before = mergeShares(request, BAR)
  const by = `run ${landed.run} of its pull request`
  const after = landed.run === 0 ? `It landed as ${sha}; neither its pull request nor the queue measured it.\n`
    : `It landed as ${sha} without being measured in the queue, because ${by} had measured it. Two such landings among the first 60: `
      + 'write `false` for `ONCE` in packages/teeth/measured-once.ts, and the queue measures every change again.\n'
  if (red !== undefined) {
    const why = `not measured: its own tests are red at that commit on every machine, first \`${red.replaceAll('`', "'").slice(0, 160)}\``
    const body = `${why}. No line of it was broken, and it is not tried again.\n\n${after}`
    return { sha, state: 'failure', description: why, title, body, differ: [] }
  }
  if (!whole.ok) {
    const why = `not measured: ${whole.error}`
    return { sha, state: 'error', description: why, title, body: `${why}\n\n${after}`, differ: [] }
  }
  const r = whole.value, now = byText(r), then = before.ok ? byText(before.value) : new Map<string, MutantResult>()
  const differ = [...now].flatMap(([k, m]) => {
    const was = then.get(k), other = was !== undefined && CAUGHT.has(was.status) !== CAUGHT.has(m.status)
    return other ? [`- \`${m.file}:${m.line}\` ${was.status} on the pull request, ${m.status} on main`] : []
  })
  const caught = r.mutants.filter((m) => CAUGHT.has(m.status)).length
  const drawn = r.bound === r.score ? '' : `, so at least ${r.bound}% of the whole change`
  const score = r.score === null ? 'nothing to break' : `${caught} of ${r.mutants.length} caught, ${r.score}%${drawn}`
  const beside = before.ok ? `${differ.length} line(s) other than on its pull request` : 'the report of its pull request is gone'
  const left = r.mutants.filter((m) => !CAUGHT.has(m.status)).map(line)
  const short = r.plan.missed === 0 ? `under the bar of ${BAR}%` : `${r.plan.missed} file(s) had no line drawn`
  const more = left.length > SHOWN ? [`- and ${left.length - SHOWN} more, in told.json of the run`] : []
  const body = [`${score}: ${short}.`, '', after, 'Lines that no test noticed:', ...left.slice(0, SHOWN), ...more, '', `${beside}.`, ...differ, '']
  return { sha, state: r.ok ? 'success' : 'failure', description: `${score}; ${beside}`, title, differ, body: r.ok ? '' : body.join('\n'), unnoticed: left }
}

/** The commits a file of an earlier run names as done; none when there is no such file. */
function doneIn(file: string): readonly string[] {
  const v: unknown = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : null
  return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []
}

/** Whether every machine had its turn with a landing: all of `1-of-6.json` to `6-of-6.json` are there, or the note of one that could not
 *  measure its share. Of a landing that some machine had no time for nothing is said: it is not done, and the next run measures it. */
function tried(at: string): boolean {
  const left = existsSync(at) ? readdirSync(at) : [], shares = left.filter((f) => f.endsWith('.json'))
  const count = Number(/-of-(\d+)\.json$/.exec(shares[0] ?? '')?.[1] ?? 1)
  return left.length > shares.length || shares.length >= count
}

/** The landings an earlier run had no time for, each with how many of its lines the next one draws. */
function drawsIn(file: string): Map<string, number> {
  const v: unknown = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : null
  const all = isRecord(v) ? Object.entries(v) : []
  return new Map(all.flatMap(([sha, n]) => typeof n === 'number' && Number.isInteger(n) && n >= FEWEST && n < LARGEST ? [[sha, n] as const] : []))
}
const wasLate = (at: string): boolean =>
  globSync('*.failed', { cwd: at }).some((f) => readFileSync(join(at, f), 'utf8').trim() === LATE)

/** `--landed list DIR`: what is due, without the commits of DIR/done.json. `--landed tell DIR`: add what was measured to DIR/done.json,
 *  whatever it says, and what ran out of time to DIR/draws.json. Exit 1 after reporting failures and errors. */
export async function landedMain(repo: string, argv: readonly string[], io: CliIo, ask: Ask): Promise<number> {
  const [verb, ...rest] = argv.filter((a) => a !== '--landed'), dir = rest[0] ?? ''
  const ledger = join(dir, 'done.json'), done = new Set(doneIn(ledger))
  const fewer = join(dir, 'draws.json'), draws = drawsIn(fewer)
  const keep = (left: readonly { readonly sha: string }[]): void => {
    writeFileSync(ledger, JSON.stringify([...done].slice(-4 * BACK)))
    writeFileSync(fewer, JSON.stringify(Object.fromEntries(left.flatMap(({ sha }) => done.has(sha) ? [] : [[sha, draws.get(sha)]]))))
  }
  if (verb === 'list') {
    const found = await due(repo, done, ask)
    io.out(JSON.stringify(found.map((l) => ({ ...l, draw: draws.get(l.sha) }))))
    keep(found)
    return 0
  }
  if (verb !== 'tell' || !existsSync(join(dir, 'landed.json'))) { io.err('usage: --landed list DIR | tell DIR'); return 2 }
  const raw: unknown = parseJson(readFileSync(join(dir, 'landed.json'), 'utf8'))
  const all = (Array.isArray(raw) ? raw.filter(isRecord) : []).map((l): Stood =>
    ({ sha: String(l['sha']), number: Number(l['number']), head: String(l['head']), run: Number(l['run']) }))
  const files = (sub: string): readonly string[] => globSync(`${sub}/**/*.json`, { cwd: dir }).toSorted().map((f) => join(dir, f))
  const told = all.filter((l) => tried(join(dir, 'main', l.sha)))
    .map((l) => tell(l, files(`main/${l.sha}`), files(`request/${l.run}`), redBy(join(dir, 'main', l.sha))))
  for (const t of told) io.err([`${t.title} (${t.sha.slice(0, 8)}): ${t.state}, ${t.description}`, ...t.differ].join('\n'))
  for (const t of told) {
    if (t.state !== 'error') { done.add(t.sha); continue }
    if (!wasLate(join(dir, 'main', t.sha))) continue
    const next = Math.max(FEWEST, Math.floor((draws.get(t.sha) ?? LARGEST) / 4))
    draws.set(t.sha, next)
    io.err(`${t.title}: out of time; the next run draws ${next} of its lines`)
  }
  keep(all)
  io.out(JSON.stringify(told))
  return told.every((t) => t.state === 'success') ? 0 : 1
}
