// src/ci-stall-guard.ts — Zero-token CI-stall detector & PreToolUse hook redirect (OSS-clean, fail-open).
// Detects passive CI waits against repos with 0 online runners (or missing label) and redirects to local verification.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK } from './forge/forge-abi.ts'
import { isExecutableFile } from './field-manual-scan.ts'
import { asRecord, parseJson } from './parse-json.ts'
import { reportUnlessMissing } from './report-error.ts'
export * from './ci-runner-probe.ts'
import { probeRunners, REPO_RE, type RunnerFetcher, type RunnerProbe } from './ci-runner-probe.ts'

export interface StallEvaluation {
  readonly schema: typeof CAST_ABI_SCHEMA
  readonly ok: boolean
  readonly exitCode: number
  readonly scriptId: 'siso-ci-stall-guard'
  readonly repo: string
  readonly label: string | null
  readonly stalled: boolean
  readonly reason: string
  readonly runnerProbe: RunnerProbe
  readonly localVerifiers: readonly string[]
  readonly advisory: string | null
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

export interface WaitMatch {
  readonly matched: boolean
  readonly repoHint: string | null
  readonly reason: string | null
}

const PR_URL_RE = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+/
const REPO_FLAG_RE = /(?:--repo|-R)(?:=|\s+)["']?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)["']?/

export function isPassiveCiWait(toolName: string, toolInput: Record<string, unknown>): WaitMatch {
  if (toolName === 'watch_pull_request' || toolName.endsWith('__watch_pull_request')) {
    const url = typeof toolInput['url'] === 'string' ? toolInput['url'] : ''
    const repoField = typeof toolInput['repository'] === 'string' ? toolInput['repository'] : ''
    const m = url.match(PR_URL_RE)
    const repoHint = m?.[1] ?? (REPO_RE.test(repoField) ? repoField : null)
    return { matched: true, repoHint, reason: 'watch_pull_request' }
  }
  if (toolName === 'Bash' || toolName === 'run_command') {
    const cmd = typeof toolInput['command'] === 'string' ? toolInput['command'] : typeof toolInput['CommandLine'] === 'string' ? toolInput['CommandLine'] : ''
    if (!cmd) return { matched: false, repoHint: null, reason: null }
    const isGhWatch = /\bgh\s+(?:pr\s+checks\b[^\n]*--watch\b|run\s+watch\b)/.test(cmd)
    const isSleepPoll = /\bsleep\b[^\n]*\bgh\s+(?:pr\s+checks|run\s+(?:view|list))\b/.test(cmd)
    if (!isGhWatch && !isSleepPoll) return { matched: false, repoHint: null, reason: null }
    const m = cmd.match(REPO_FLAG_RE)
    return { matched: true, repoHint: m?.[1] ?? null, reason: isGhWatch ? 'gh-watch' : 'sleep-poll' }
  }
  return { matched: false, repoHint: null, reason: null }
}

export function detectGitHubRepo(cwd: string = process.cwd()): string | null {
  try {
    const res = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 800 })
    if (res.status !== 0) return null
    const url = res.stdout.trim()
    const m = url.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/)
    return m?.[1] ?? null
  } catch {
    return null
  }
}

export function detectLocalVerifiers(cwd: string = process.cwd()): string[] {
  const root = resolve(cwd)
  const out: string[] = []
  if (existsSync(join(root, 'ops/ci/local-verify.ts'))) out.push('node ops/ci/local-verify.ts --verify-only')
  const warmDir = join(root, 'ops/warm-ci')
  try {
    for (const ent of readdirSync(warmDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (ent.isFile() && !ent.name.includes('.') && isExecutableFile(join(warmDir, ent.name))) {
        out.push(`ops/warm-ci/${ent.name} --mode focus`)
        break
      }
    }
  } catch (error) { reportUnlessMissing('warm-ci launchers unreadable', error) }
  if (existsSync(join(root, 'ops/ci-v3/verify-all.ts'))) out.push('TZ=UTC node ops/ci-v3/verify-all.ts --mode pr-fast --base origin/main')
  if (existsSync(join(root, 'bin/ci-run'))) out.push('bin/ci-run --changed')
  try {
    const scripts = asRecord(asRecord(parseJson(readFileSync(join(root, 'package.json'), 'utf8')))['scripts'])
    if (typeof scripts['verify'] === 'string') out.push('TZ=UTC npm run verify')
    else if (typeof scripts['test'] === 'string' && out.length === 0) out.push('npm test')
  } catch (error) { reportUnlessMissing('package.json unreadable', error) }
  return out
}

export function evaluateCiStall(opts: {
  readonly repo: string
  readonly label?: string | null | undefined
  readonly cwd?: string
  readonly cacheDir?: string | undefined
  readonly ttlSec?: number | undefined
  readonly fetcher?: RunnerFetcher | undefined
}): StallEvaluation {
  const t0 = performance.now()
  const label = opts.label?.trim() || null
  const runnerProbe = probeRunners(opts.repo, { cacheDir: opts.cacheDir, ttlSec: opts.ttlSec, fetcher: opts.fetcher })
  const localVerifiers = detectLocalVerifiers(opts.cwd ?? process.cwd())
  let stalled = false
  let reason = 'runners-online'
  if (!runnerProbe.ok) {
    reason = `probe-unavailable: ${runnerProbe.error ?? 'unknown'}`
  } else if (runnerProbe.total > 0 && runnerProbe.online === 0) {
    stalled = true
    reason = `0/${runnerProbe.total} self-hosted runners online for ${opts.repo}`
  } else if (label && !runnerProbe.onlineLabels.includes(label)) {
    stalled = true
    reason = `0 online runners match label "${label}" for ${opts.repo}`
  }
  const cmdHint = localVerifiers.length ? localVerifiers.slice(0, 2).join(' | ') : 'TZ=UTC npm run verify'
  const advisory = stalled
    ? `[SISO CI-STALL GUARD] ${reason}. Don't sit idle. Never merge on red; if main is red, fix main first. Green means GitHub's required checks passed on ` +
      `the exact head. Verify locally meanwhile (${cmdHint}); see ~/.siso/SUPERCHARGED.md.`
    : null
  return {
    schema: CAST_ABI_SCHEMA,
    ok: !stalled,
    exitCode: stalled ? EXIT_FAIL : EXIT_OK,
    scriptId: 'siso-ci-stall-guard',
    repo: opts.repo,
    label,
    stalled,
    reason,
    runnerProbe,
    localVerifiers,
    advisory,
    wallMs: Number((performance.now() - t0).toFixed(3)),
    tokens: 0,
    costUsd: 0,
  }
}

export function runPreToolHook(
  rawStdin: string,
  opts: { readonly cwd?: string; readonly cacheDir?: string; readonly ttlSec?: number; readonly fetcher?: RunnerFetcher } = {},
): string | null {
  let payload: Record<string, unknown>
  try {
    payload = asRecord(parseJson(rawStdin))
  } catch {
    return null
  }
  const toolName = typeof payload['tool_name'] === 'string' ? payload['tool_name'] : ''
  const toolInput = payload['tool_input'] && typeof payload['tool_input'] === 'object' ? (payload['tool_input'] as Record<string, unknown>) : {}
  const match = isPassiveCiWait(toolName, toolInput)
  if (!match.matched) return null
  const cwd = typeof payload['cwd'] === 'string' && payload['cwd'] ? payload['cwd'] : (opts.cwd ?? process.cwd())
  const repo = match.repoHint ?? detectGitHubRepo(cwd)
  if (!repo) return null
  const ev = evaluateCiStall({ repo, cwd, cacheDir: opts.cacheDir, ttlSec: opts.ttlSec, fetcher: opts.fetcher })
  if (!ev.stalled || !ev.advisory) return null
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: ev.advisory,
    },
  })
}
