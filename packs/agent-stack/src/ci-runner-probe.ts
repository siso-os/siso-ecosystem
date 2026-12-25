// GitHub self-hosted runner probe for the CI-stall guard: asks `gh`, caches briefly, never throws.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { asRecord, isRecord, isStringArray, parseJson, records, stringOr } from './parse-json.ts'
import { reportError, reportUnlessMissing } from './report-error.ts'

export interface RunnerRecord {
  readonly name: string
  readonly status: string
  readonly busy: boolean
  readonly labels: readonly string[]
}

export interface RunnerProbe {
  readonly ok: boolean
  readonly repo: string
  readonly total: number
  readonly online: number
  readonly busy: number
  readonly offline: number
  readonly onlineLabels: readonly string[]
  readonly cached: boolean
  readonly error?: string
}

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const isRunnerRecord = (v: unknown): v is RunnerRecord =>
  isRecord(v) && typeof v['name'] === 'string' && typeof v['status'] === 'string' && typeof v['busy'] === 'boolean' && isStringArray(v['labels'])
const isRunnerList = (v: unknown): v is RunnerRecord[] => Array.isArray(v) && v.every(isRunnerRecord)

function summarizeRunners(repo: string, runners: readonly RunnerRecord[], cached: boolean): RunnerProbe {
  let online = 0, busy = 0, offline = 0
  const labels = new Set<string>()
  for (const r of runners) {
    if (r.status === 'online') {
      online++
      if (r.busy) busy++
      for (const l of r.labels) labels.add(l)
    } else offline++
  }
  return { ok: true, repo, total: runners.length, online, busy, offline, onlineLabels: [...labels].toSorted(), cached }
}

export type RunnerFetcher = (repo: string) => { ok: true; runners: RunnerRecord[] } | { ok: false; error: string }

function defaultGhRunnerFetcher(repo: string): { ok: true; runners: RunnerRecord[] } | { ok: false; error: string } {
  const res = spawnSync('gh', ['api', `repos/${repo}/actions/runners`], { encoding: 'utf8', timeout: 1500 })
  if (res.error) return { ok: false, error: res.error.message }
  if (res.status !== 0) return { ok: false, error: (res.stderr || `gh exit ${res.status}`).trim().slice(0, 160) }
  try {
    const raw = asRecord(parseJson(res.stdout))
    const runners = raw['runners'] ?? []
    if (!Array.isArray(runners)) throw new TypeError('gh reply: runners is not a list')
    const list = records(runners).map((r) => ({
      name: stringOr(r['name'], ''),
      status: stringOr(r['status'], 'offline'),
      busy: Boolean(r['busy']),
      labels: records(r['labels']).map((l) => stringOr(l['name'], '')).filter(Boolean),
    }))
    return { ok: true, runners: list }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

export function probeRunners(
  repo: string,
  opts: { readonly cacheDir?: string | undefined; readonly ttlSec?: number | undefined; readonly fetcher?: RunnerFetcher | undefined } = {},
): RunnerProbe {
  if (!REPO_RE.test(repo)) {
    return { ok: false, repo, total: 0, online: 0, busy: 0, offline: 0, onlineLabels: [], cached: false, error: 'invalid repo name' }
  }
  const cacheDir = opts.cacheDir ?? join(homedir(), '.cache/siso-ci-stall-guard')
  const ttlSec = opts.ttlSec ?? 60
  const cacheFile = join(cacheDir, `${repo.replace('/', '__')}.json`)
  if (ttlSec > 0 && existsSync(cacheFile)) {
    try {
      const ageSec = (Date.now() - statSync(cacheFile).mtimeMs) / 1000
      if (ageSec >= -5 && ageSec < ttlSec) {
        const cached = asRecord(parseJson(readFileSync(cacheFile, 'utf8')))['runners']
        if (isRunnerList(cached)) return summarizeRunners(repo, cached, true)
      }
    } catch (error) { reportUnlessMissing('runner cache unreadable, refetching', error) }
  }
  const fetched = (opts.fetcher ?? defaultGhRunnerFetcher)(repo)
  if (!fetched.ok) {
    return { ok: false, repo, total: 0, online: 0, busy: 0, offline: 0, onlineLabels: [], cached: false, error: fetched.error }
  }
  if (ttlSec > 0) {
    try {
      mkdirSync(cacheDir, { recursive: true })
      writeFileSync(cacheFile, JSON.stringify({ repo, runners: fetched.runners }) + '\n')
    } catch (error) { reportError('runner cache not written', error) }
  }
  return summarizeRunners(repo, fetched.runners, false)
}
