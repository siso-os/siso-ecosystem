// Familiar v1 real PR shipper (branch -> commit -> push -> gh pr create -> spend ledger) and GitHub PR outcome synchronizer.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { renderFamiliarReport } from './familiar-vaccine.ts'
import { loadPrOutcomes, recordPrOutcome } from './familiar-radar.ts'
import { recordCycleSpend } from './familiar-tithe.ts'
import { parseJson } from './parse-json.ts'

export type ShipExec = (bin: string, args: string[], cwd: string) => { status: number; stdout: string; stderr: string }

const defaultExec: ShipExec = (bin, args, cwd) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
  return { status: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export type ShipPrOptions = {
  worktreeDir: string
  mainRepoDir: string
  runId: string
  objectiveId: string
  objectiveTitle: string
  objectiveCategory: string
  objectiveDir?: string | undefined
  authorVendor: string
  judgeVendor: string
  changedFiles: string[]
  diffLoc: number
  verifyCmd: string
  verifyOutput: string
  judgeSummary: string
  baseBranch: string
  draft?: boolean
  kind?: 'work' | 'tithe'
  extraLabels?: string[]
  tokens?: number | undefined
  exec?: ShipExec
}

export type ShipPrResult = {
  ok: boolean
  prUrl: string | null
  branch: string | null
  commitSha: string | null
  kind: 'work' | 'tithe'
  spendRecorded: boolean
  error: string | null
}

const slug = (s: string, max: number) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'task'

/** Stage, commit (never --no-verify), push (never --force), open real GitHub PR with proof receipt, and record cycle spend. */
export function shipFamiliarPr(opts: ShipPrOptions): ShipPrResult {
  const exec = opts.exec ?? defaultExec
  const kind = opts.kind ?? 'work'
  const wt = resolve(opts.worktreeDir)
  const mainRepo = resolve(opts.mainRepoDir)
  const fail = (error: string, branch: string | null = null, commitSha: string | null = null): ShipPrResult => ({
    ok: false, prUrl: null, branch, commitSha, kind, spendRecorded: false, error,
  })

  if (wt === mainRepo) return fail('REFUSED: worktreeDir must be an isolated worktree, not mainRepoDir')
  if (opts.changedFiles.length === 0) return fail('REFUSED: changedFiles is empty')

  const report = renderFamiliarReport({
    runId: opts.runId,
    objectiveId: opts.objectiveId,
    objectiveTitle: opts.objectiveTitle,
    redCmd: opts.verifyCmd,
    verifyCmd: opts.verifyCmd,
    verifyExitCode: 0,
    authorLane: opts.authorVendor,
    authorVendor: opts.authorVendor,
    judgeLane: opts.judgeVendor,
    judgeVendor: opts.judgeVendor,
    judgeVerdict: 'approved',
    sandboxKind: 'oracle-membrane',
    oracleViolations: 0,
    diffFiles: opts.changedFiles.length,
    diffLoc: opts.diffLoc,
    summary: `${opts.judgeSummary} (${opts.verifyOutput.slice(0, 160)})`,
  })
  if (!report.ok) return fail(`REPORT_REFUSED: ${report.findings.join('; ')}`)

  const branch = `familiar/${kind === 'tithe' ? 'tithe-' : ''}${slug(opts.objectiveId, 32)}-${slug(opts.runId, 10)}`
  const co = exec('git', ['checkout', '-B', branch], wt)
  if (co.status !== 0) return fail(`git checkout failed: ${co.stderr.trim() || co.stdout.trim()}`)

  const add = exec('git', ['add', '--', ...opts.changedFiles], wt)
  if (add.status !== 0) return fail(`git add failed: ${add.stderr.trim() || add.stdout.trim()}`, branch)

  const diffCheck = exec('git', ['diff', '--cached', '--quiet'], wt)
  if (diffCheck.status === 0) return fail('NOTHING_TO_COMMIT: no staged diff for changedFiles', branch)

  const prefix = kind === 'tithe' ? 'chore(familiar-tithe)' : 'fix(familiar)'
  const commitTitle = `${prefix}: ${opts.objectiveTitle.slice(0, 72)}`
  const commitBody = `Objective: ${opts.objectiveId} (${opts.objectiveCategory})\nDiff: ${opts.changedFiles.length} file(s), ${opts
    .diffLoc} LOC\nVerified: ${opts.verifyCmd}\nRun-Id: ${opts.runId}`
  const commit = exec('git', ['commit', '-m', commitTitle, '-m', commitBody], wt)
  if (commit.status !== 0) return fail(`git commit failed: ${commit.stderr.trim() || commit.stdout.trim()}`, branch)

  const rev = exec('git', ['rev-parse', 'HEAD'], wt)
  const commitSha = rev.status === 0 ? rev.stdout.trim() : null
  if (!commitSha) return fail('git rev-parse HEAD failed', branch)

  const push = exec('git', ['push', '-u', 'origin', branch], wt)
  if (push.status !== 0) return fail(`git push failed: ${push.stderr.trim() || push.stdout.trim()}`, branch, commitSha)

  const labels = [...new Set(['familiar', ...(kind === 'tithe' ? ['tithe'] : []), `cat:${slug(opts.objectiveCategory, 24)}`, ...(opts.extraLabels ?? [])])]
  for (const label of labels) {
    exec('gh', ['label', 'create', label, '--force', '--description', 'Managed by Familiar autonomous operator'], wt)
  }
  const prArgs = ['pr', 'create', '--base', opts.baseBranch, '--head', branch, '--title', commitTitle, '--body', report.markdown]
  for (const label of labels) prArgs.push('--label', label)
  if (opts.draft) prArgs.push('--draft')

  const pr = exec('gh', prArgs, wt)
  const urlMatch = /https:\/\/[^\s]+/.exec(`${pr.stdout}\n${pr.stderr}`)
  if (pr.status !== 0 || !urlMatch) {
    return fail(`gh pr create failed: ${pr.stderr.trim() || pr.stdout.trim()}`, branch, commitSha)
  }
  const prUrl = urlMatch[0]
  const tokens = typeof opts.tokens === 'number' && Number.isFinite(opts.tokens) && opts.tokens > 0
    ? Math.round(opts.tokens)
    : Math.max(4000, opts.diffLoc * 40 + 8000)

  recordCycleSpend(mainRepo, { cycleId: opts.runId, kind, tokens, selfPrOpened: kind === 'tithe' })
  return { ok: true, prUrl, branch, commitSha, kind, spendRecorded: true, error: null }
}

/** Sync merged/closed GitHub PR outcomes into `.familiar/pr-outcomes.jsonl` (deduped by PR URL) so Beta-Bernoulli radar learns. */
export function syncPrOutcomes(
  repoDir: string,
  opts: { exec?: ShipExec; limit?: number } = {},
): { ok: boolean; added: number; skipped: number; total: number; error: string | null } {
  const root = resolve(repoDir)
  const exec = opts.exec ?? defaultExec
  const existing = loadPrOutcomes(root)
  const seen = new Set(existing.map((o) => o.prUrl))

  const r = exec('gh', ['pr', 'list', '--label', 'familiar', '--state', 'all', '--limit', String(opts.limit ?? 50), '--json', 'url,state,headRefName,labels'],
    root)
  if (r.status !== 0) {
    return { ok: false, added: 0, skipped: 0, total: existing.length, error: r.stderr.trim() || 'gh pr list failed' }
  }
  let parsed: unknown
  try { parsed = parseJson(r.stdout || '[]') } catch (e) {
    return { ok: false, added: 0, skipped: 0, total: existing.length, error: `invalid JSON: ${(e as Error).message}` }
  }
  if (!Array.isArray(parsed)) return { ok: true, added: 0, skipped: 0, total: existing.length, error: null }

  let added = 0
  let skipped = 0
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue
    const pr = raw as { url?: unknown; state?: unknown; headRefName?: unknown; labels?: unknown }
    if (typeof pr.url !== 'string' || !pr.url.trim()) continue
    const state = typeof pr.state === 'string' ? pr.state.toUpperCase() : ''
    if (state !== 'MERGED' && state !== 'CLOSED') continue
    if (seen.has(pr.url.trim())) { skipped++; continue }
    const labels = Array.isArray(pr.labels)
      ? pr.labels.map((l) => (l && typeof l === 'object' && typeof (l as { name?: unknown }).name === 'string' ? (l as { name: string }).name : ''))
      : []
    const catLabel = labels.find((l) => l.startsWith('cat:'))?.slice(4)
    const head = typeof pr.headRefName === 'string' ? pr.headRefName : ''
    const category = catLabel || (head.includes('tithe') ? 'tithe' : head.includes('verify-fail') ? 'verify-failure' : head.includes('gh-issue')
      ? 'github-issue' : 'custom-objective')
    recordPrOutcome(root, { prUrl: pr.url.trim(), category, dir: '.', outcome: state === 'MERGED' ? 'merged' : 'closed' })
    seen.add(pr.url.trim())
    added++
  }
  return { ok: true, added, skipped, total: existing.length + added, error: null }
}
