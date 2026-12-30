// What landed on the word of its pull request's run (measured-once.ts) is measured on main afterwards, and nobody waits for it: landed-mutants.yml,
// six machines, each with its share of every landing. Each run hands the next the commits that are done. What is under the bar is told once, in
// one issue: a commit does not change, so to measure it again says the same. What could not be measured stays due and turns the run red.
import { existsSync, globSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts'
import type { Ask } from '../host/index.ts'
import { CAUGHT, type CliIo, type MutantResult, type Report } from './diff-mutants.ts'
import { git, listIn, stoodFor, type Stood } from './measured-once.ts'
import { mergeShares } from './mutant-shares.ts'

const BACK = 100, BAR = 80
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

/** What main's own measuring says of one landing, beside what its pull request saw. */
export function tell(landed: Stood, main: readonly string[], request: readonly string[]): Told & { readonly differ: readonly string[] } {
  const { sha, number } = landed, title = `The mutants of #${number} on main`, whole = mergeShares(main, BAR), before = mergeShares(request, BAR)
  const by = `run ${landed.run} of its pull request`
  const after = landed.run === 0 ? `It landed as ${sha}; neither its pull request nor the queue measured it.\n`
    : `It landed as ${sha} without being measured in the queue, because ${by} had measured it. Two such landings among the first 60: `
      + 'write `false` for `ONCE` in packages/teeth/measured-once.ts, and the queue measures every change again.\n'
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
  const red = r.plan.missed === 0 ? `under the bar of ${BAR}%` : `${r.plan.missed} file(s) had no line drawn`
  const more = left.length > SHOWN ? [`- and ${left.length - SHOWN} more, in told.json of the run`] : []
  const body = [`${score}: ${red}.`, '', after, 'Lines that no test noticed:', ...left.slice(0, SHOWN), ...more, '', `${beside}.`, ...differ, '']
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

/** `--landed list DIR`: what is due, without the commits of DIR/done.json. `--landed tell DIR`:
 *  add what was measured to DIR/done.json, whatever it says. Exit 1 after reporting failures and errors. */
export async function landedMain(repo: string, argv: readonly string[], io: CliIo, ask: Ask): Promise<number> {
  const [verb, ...rest] = argv.filter((a) => a !== '--landed'), dir = rest[0] ?? ''
  const ledger = join(dir, 'done.json'), done = new Set(doneIn(ledger))
  const keep = (): void => { writeFileSync(ledger, JSON.stringify([...done].slice(-4 * BACK))) }
  if (verb === 'list') { io.out(JSON.stringify(await due(repo, done, ask))); keep(); return 0 }
  if (verb !== 'tell' || !existsSync(join(dir, 'landed.json'))) { io.err('usage: --landed list DIR | tell DIR'); return 2 }
  const raw: unknown = parseJson(readFileSync(join(dir, 'landed.json'), 'utf8'))
  const all = (Array.isArray(raw) ? raw.filter(isRecord) : []).map((l): Stood =>
    ({ sha: String(l['sha']), number: Number(l['number']), head: String(l['head']), run: Number(l['run']) }))
  const files = (sub: string): readonly string[] => globSync(`${sub}/**/*.json`, { cwd: dir }).toSorted().map((f) => join(dir, f))
  const told = all.filter((l) => tried(join(dir, 'main', l.sha))).map((l) => tell(l, files(`main/${l.sha}`), files(`request/${l.run}`)))
  for (const t of told) io.err([`${t.title} (${t.sha.slice(0, 8)}): ${t.state}, ${t.description}`, ...t.differ].join('\n'))
  for (const t of told) if (t.state !== 'error') done.add(t.sha)
  keep()
  io.out(JSON.stringify(told))
  return told.every((t) => t.state === 'success') ? 0 : 1
}
