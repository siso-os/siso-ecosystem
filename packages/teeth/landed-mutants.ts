// What landed on the word of its pull request's run (measured-once.ts) is measured on main afterwards, and nobody waits for it: landed-mutants.yml,
// one machine. Each run hands the next the commits that are done. Under the bar, or not to be measured, opens an issue; a line that differs
// from what its pull request saw without that is only written down.
import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts'
import type { Ask } from '../host/index.ts'
import { CAUGHT, type CliIo, type MutantResult, type Report } from './diff-mutants.ts'
import { git, listIn, stoodFor, type Stood } from './measured-once.ts'
import { mergeShares } from './mutant-shares.ts'

const FLOW = '.github/workflows/verify.yml', BACK = 100, BAR = 80

/** The shell of a step of verify.yml by its anchor, so that its pinned tools and their checksums stand in one place. */
export function stepScript(flow: string, anchor: string): string {
  const lines = flow.split('\n'), at = lines.findIndex((l) => l.trim() === `- &${anchor}`),
    run = lines.findIndex((l, i) => i > at && l === '        run: |'), next = lines.findIndex((l, i) => i > at && /^ {6}- /.test(l))
  const text = lines.slice(run + 1, next).filter((l) => !/^ {6}#/.test(l))
  if (at < 0 || run < 0 || next < run || text.some((l) => l.includes('${{'))) throw new Error(`${FLOW} has no plain step &${anchor}`)
  return `${text.map((l) => l.slice(10)).join('\n')}\n`
}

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
    if (!jobs.some((j) => j['name'] === 'queue-mutants' && j['conclusion'] === 'skipped')) { done.add(sha); return null }
    const stood = await stoodFor(null, sha, title, ask)
    return typeof stood === 'string' ? { sha, number: Number(/\(#(\d+)\)$/.exec(title)?.[1] ?? 0), head: '', run: 0 } : stood
  })
  return found.filter((f) => f !== null)
}

/** One landing as the summary tells it, and as an issue when there is a `body`. */
export interface Told {
  readonly sha: string; readonly state: 'success' | 'failure' | 'error'
  readonly description: string; readonly title: string; readonly body: string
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
  const by = landed.run === 0 ? 'its pull request' : `run ${landed.run} of its pull request`
  const after = `It landed as ${sha} without being measured in the queue, because ${by} had measured it. Two such landings among the first 60: `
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
  const body = [`${score}: ${red}.`, '', after, 'Lines that no test noticed:', ...left.slice(0, 200), '', `${beside}.`, ...differ, '']
  return { sha, state: r.ok ? 'success' : 'failure', description: `${score}; ${beside}`, title, differ, body: r.ok ? '' : body.join('\n') }
}

/** The commits a file of an earlier run names as done; none when there is no such file. */
function doneIn(file: string): readonly string[] {
  const v: unknown = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : null
  return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []
}

/** `--landed setup ANCHOR..` prints steps of verify.yml. `--landed list DIR`: what is due, without the commits of DIR/done.json. `--landed tell DIR`:
 *  what the reports there say of DIR/landed.json, and DIR/done.json with those commits too. */
export async function landedMain(repo: string, argv: readonly string[], io: CliIo, ask: Ask): Promise<number> {
  const [verb, ...rest] = argv.filter((a) => a !== '--landed'), dir = rest[0] ?? ''
  if (verb === 'setup') { for (const a of rest) io.out(`(\n${stepScript(readFileSync(join(repo, FLOW), 'utf8'), a)})`); return 0 }
  const ledger = join(dir, 'done.json'), done = new Set(doneIn(ledger))
  const keep = (): void => { writeFileSync(ledger, JSON.stringify([...done].slice(-4 * BACK))) }
  if (verb === 'list') { io.out(JSON.stringify(await due(repo, done, ask))); keep(); return 0 }
  if (verb !== 'tell' || !existsSync(join(dir, 'landed.json'))) { io.err('usage: --landed setup ANCHOR.. | list DIR | tell DIR'); return 2 }
  const raw: unknown = parseJson(readFileSync(join(dir, 'landed.json'), 'utf8'))
  const all = (Array.isArray(raw) ? raw.filter(isRecord) : []).map((l): Stood =>
    ({ sha: String(l['sha']), number: Number(l['number']), head: String(l['head']), run: Number(l['run']) }))
  const files = (sub: string): readonly string[] => globSync(`${sub}/**/*.json`, { cwd: dir }).toSorted().map((f) => join(dir, f))
  // A landing this run had no time for has no folder: it is not done, and the next run measures it.
  const told = all.filter((l) => existsSync(join(dir, 'main', l.sha))).map((l) => tell(l, files(`main/${l.sha}`), files(`request/${l.run}`)))
  for (const t of told) io.err([`${t.title} (${t.sha.slice(0, 8)}): ${t.state}, ${t.description}`, ...t.differ].join('\n'))
  for (const t of told) done.add(t.sha)
  keep()
  io.out(JSON.stringify(told))
  return 0
}
