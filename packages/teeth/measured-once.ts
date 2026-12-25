// The queue does not plant again what every change in its run has had planted in its own pull request, on exactly the content that lands. Of 199
// queue runs of 24 and 25 Dec 2026 none that landed scored otherwise than its request; 3 of 5,719 lines did. Asking again was the last job to end
// in 23 of 60 landings. What lands so is measured on main afterwards (landed-mutants.yml).
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts'
import { gitRead, type Ask } from '../host/index.ts'

/** Two landings under the bar on main among the first 60, and the queue measures every change again: write `false`. */
const ONCE = true
/** The run of a pull request that stands for what landed as `sha`. */
export interface Stood { readonly sha: string; readonly number: number; readonly head: string; readonly run: number }

export const git = (repo: string, ...args: string[]): string | null => {
  const r = gitRead(repo, args)
  return r.status === 0 ? r.out.toString('utf8').trim() : null
}
export const listIn = (text: string | null, key: string): readonly Record<string, unknown>[] | null => {
  const v: unknown = text === null ? null : parseJson(text), all = isRecord(v) ? v[key] : null
  return Array.isArray(all) ? all.filter(isRecord) : null
}

/** Every share of `mutants` there once and green: true. A draft's run, where the job was skipped: null. Anything else: false. */
function measured(jobs: readonly Record<string, unknown>[]): boolean | null {
  const mine = jobs.filter((j) => /^mutants\b/.test(String(j['name'])))
  if (mine.length === 1 && mine[0]?.['conclusion'] === 'skipped') return null
  const shares = mine.map((j) => /^mutants \((\d+)\/(\d+)\)$/.exec(String(j['name'])) ?? []), count = Number(shares[0]?.[2])
  return mine.every((j) => j['conclusion'] === 'success') && shares.every((s) => Number(s[2]) === count)
    && new Set(shares.map((s) => Number(s[1]))).size === count && shares.every((s) => Number(s[1]) >= 1 && Number(s[1]) <= count)
}

/** The run that stands for one commit of the queue, or why none does. `repo` is null once it has landed: its branch may be gone by then. */
export async function stoodFor(repo: string | null, sha: string, title: string, ask: Ask): Promise<Stood | string> {
  const number = Number(/ \(#(\d+)\)$/.exec(title)?.[1] ?? 0)
  if (number === 0) return `${sha.slice(0, 8)} names no pull request`
  const told: unknown = parseJson(await ask(`pulls/${number}`) ?? 'null'), of = isRecord(told) ? told['head'] : null
  const head = isRecord(of) ? String(of['sha']) : ''
  if (!/^[0-9a-f]{40}$/.test(head)) return `GitHub does not say what #${number} is`
  // By content and not by GitHub's word alone: its head, merged into what stood before it, has to give this very tree.
  const lands = repo === null || git(repo, 'merge-tree', '--write-tree', `${sha}^1`, head) === git(repo, 'rev-parse', `${sha}^{tree}`)
  if (!lands) return `#${number} at ${head.slice(0, 8)} is not what lands`
  const all = listIn(await ask(`actions/workflows/verify.yml/runs?event=pull_request&head_sha=${head}&per_page=100`), 'workflow_runs')
  const runs = (all ?? []).filter((r) => r['conclusion'] !== 'cancelled' && r['head_sha'] === head)
  if (runs.length === 0) return `no run of #${number} at ${head.slice(0, 8)}`
  const said = await mapBounded(runs, 4, async (r) => {
    if (r['conclusion'] !== 'success') return false
    const jobs = listIn(await ask(`actions/runs/${String(r['id'])}/jobs?per_page=100`), 'jobs')
    return jobs === null ? false : measured(jobs)
  })
  const at = said.indexOf(true)
  if (at === -1 || said.includes(false)) return `#${number} at ${head.slice(0, 8)} was not measured, or not in every run`
  return { sha, number, head, run: Number(runs[at]?.['id']) }
}

/** The runs that stand for everything from `base` to `tip`, the oldest first, or the first reason to measure it here. */
export async function stoodIn(repo: string, base: string, tip: string, ask: Ask, once = ONCE): Promise<readonly Stood[] | string> {
  if (!once) return 'the queue measures every change itself'
  const log = git(repo, 'log', '--first-parent', '--reverse', '--format=%H %s', `${base}..${tip}`)
  const commits = (log ?? '').split('\n').filter(Boolean).map((l) => [l.slice(0, 40), l.slice(41)] as const), last = commits.at(-1)
  if (last === undefined) return 'nothing lands'
  // Only this landing's own: a release ahead of it is one more change, with a pull request that measured it.
  if (/^\d+\.\d+\.\d+: /.test(last[1])) return 'a release measures everything itself'
  const said = await mapBounded(commits, 4, ([sha, title]) => stoodFor(repo, sha, title, ask))
  return said.find((s) => typeof s === 'string') ?? said.filter((s) => typeof s !== 'string')
}

/** `measured=..` as $GITHUB_OUTPUT takes it: the run that stands for each change, or nothing, and then the queue measures. */
export async function standingMain(repo: string, base: string, io: { out: (s: string) => void; err: (s: string) => void }, ask: Ask): Promise<number> {
  const said = await stoodIn(repo, base, 'HEAD', ask).catch((e: unknown) => `the lookup failed: ${String(e)}`)
  io.err(typeof said === 'string' ? `measured in the queue: ${said}` : `measured in ${said.length} pull request(s) already`)
  io.out(`measured=${typeof said === 'string' ? '' : said.map((s) => `#${s.number} at ${s.head.slice(0, 8)} by run ${s.run}`).join(', ')}`)
  return 0
}
