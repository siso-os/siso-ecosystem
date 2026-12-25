// Familiar v0 preflight: STALE_CHECKOUT, pinned-lane budget cap, WIP cap, 80%/95% headroom ratchet, atomic disjoint scratch.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { listRepoFiles } from './familiar-membrane.ts'
import type { FamiliarPolicy } from './familiar-policy.ts'
import { countLines } from './spell-verify.ts'

export type HeadroomMetric = {
  name: string
  current: number
  cap: number
  pct: number
  status: 'ok' | 'warn' | 'fail'
  target?: string
}

export type PreflightResult = {
  ok: boolean
  blockers: string[]
  warnings: string[]
  localHeadSha: string | null
  originHeadSha: string | null
  headroom: HeadroomMetric[]
  scratchDir: string | null
}

/** POSIX single-quote a string safely for shell command templates. */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

export function runGit(repoDir: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' })
  return { ok: r.status === 0, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() }
}

/** Measure repo-wide size, max file size, boot-file bytes, and skill/spell line counts against 80%/95% thresholds. */
export function measureHeadroom(repoDir: string, policy: FamiliarPolicy): HeadroomMetric[] {
  const root = resolve(repoDir)
  let totalBytes = 0
  let maxFileBytes = 0
  let maxFilePath = ''
  let maxBootBytes = 0
  let maxBootPath = ''
  let maxSkillLines = 0
  let maxSkillPath = ''

  for (const rel of listRepoFiles(root)) {
    const abs = join(root, rel)
    const size = statSync(abs).size
    totalBytes += size
    if (size > maxFileBytes) { maxFileBytes = size; maxFilePath = rel }
    if (/(?:^|\/)(?:AGENTS(?:\.[A-Za-z0-9_-]+)?\.md|CLAUDE\.md)$/i.test(rel) && size > maxBootBytes) {
      maxBootBytes = size; maxBootPath = rel
    }
    if (/(?:^|\/)(?:SKILL|SPELL)\.md$/i.test(rel)) {
      const lines = countLines(readFileSync(abs, 'utf8'))
      if (lines > maxSkillLines) { maxSkillLines = lines; maxSkillPath = rel }
    }
  }

  const rate = (name: string, current: number, cap: number, target?: string): HeadroomMetric => {
    const pct = Math.round((current / cap) * 1000) / 10
    const status = pct >= policy.headroom.failPct ? 'fail' : pct >= policy.headroom.warnPct ? 'warn' : 'ok'
    return { name, current, cap, pct, status, ...(target ? { target } : {}) }
  }
  return [
    rate('repo-bytes', totalBytes, policy.headroom.maxRepoBytes),
    rate('max-file-bytes', maxFileBytes, policy.headroom.maxFileBytes, maxFilePath || undefined),
    rate('boot-bytes', maxBootBytes, policy.headroom.bootMaxBytes, maxBootPath || undefined),
    rate('skill-lines', maxSkillLines, policy.headroom.skillMaxLines, maxSkillPath || undefined),
  ]
}

/**
 * Atomic per-worker disjoint scratch allocator (no TOCTOU race).
 * Fails closed on SCRATCH_COLLISION; optional `idempotentReuse` lets a T3 workflow retry its own preflight step safely.
 */
export function allocateDisjointScratch(
  scratchBase: string,
  runId: string,
  workerId: string,
  opts: { idempotentReuse?: boolean | undefined } = {},
): { ok: boolean; dir: string; error?: string } {
  const safe = (s: string) => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'
  if (!safe(runId) || !safe(workerId)) {
    return { ok: false, dir: '', error: 'runId and workerId must be safe alphanumeric/._- tokens' }
  }
  const runDir = join(resolve(scratchBase), runId)
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  if (lstatSync(runDir).isSymbolicLink()) {
    return { ok: false, dir: '', error: 'SCRATCH_SYMLINK_REFUSED: scratch run directory is a symlink' }
  }
  const dir = join(runDir, workerId)
  const ownerMarker = `${runId}:${workerId}`
  try {
    mkdirSync(dir, { recursive: false, mode: 0o700 })
    writeFileSync(join(dir, '.owner'), `${ownerMarker}\n`, { mode: 0o600 })
    return { ok: true, dir }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      const st = lstatSync(dir, { throwIfNoEntry: false })
      const ownerPath = join(dir, '.owner')
      if (opts.idempotentReuse && st?.isDirectory() && existsSync(ownerPath) && readFileSync(ownerPath, 'utf8').trim() === ownerMarker) {
        return { ok: true, dir }
      }
      return { ok: false, dir, error: `SCRATCH_COLLISION: ${dir} already exists for another worker` }
    }
    return { ok: false, dir, error: `SCRATCH_ALLOC_FAILED: ${(e as Error).message}` }
  }
}

/** Run all $0 preflight mechanical guards before spawning any LLM worker. */
export function runPreflight(
  repoDir: string,
  policy: FamiliarPolicy,
  opts: {
    laneUsedPct?: number | undefined
    openPrs?: number | undefined
    allowLocalHead?: boolean
    allowDeflationOnly?: boolean
    scratchBase?: string | undefined
    runId?: string | undefined
    workerId?: string | undefined
    idempotentScratch?: boolean
  } = {},
): PreflightResult {
  const root = resolve(repoDir)
  const blockers: string[] = []
  const warnings: string[] = []

  const localHead = runGit(root, ['rev-parse', 'HEAD'])
  const originRef = `origin/${policy.baseBranch}`
  const originHead = runGit(root, ['rev-parse', '--verify', originRef])
  const localHeadSha = localHead.ok ? localHead.stdout : null
  const originHeadSha = originHead.ok ? originHead.stdout : null
  if (!localHeadSha) {
    blockers.push('NOT_A_GIT_REPO: could not resolve HEAD')
  } else if (!originHeadSha) {
    if (!opts.allowLocalHead) blockers.push(`ORIGIN_REF_MISSING: ${originRef} not found (fetch origin or pass --allow-local-head)`)
  } else if (localHeadSha !== originHeadSha && !opts.allowLocalHead) {
    const behind = runGit(root, ['rev-list', '--count', `${localHeadSha}..${originHeadSha}`])
    if (!behind.ok || !/^\d+$/.test(behind.stdout)) blockers.push(`STALE_CHECKOUT: could not compare HEAD against ${originRef}`)
    else if (Number(behind.stdout) > 0) {
      blockers.push(`STALE_CHECKOUT: HEAD (${localHeadSha.slice(0, 8)}) is ${behind.stdout} commit(s) behind ${originRef} (${originHeadSha.slice(0, 8)})`)
    }
  }

  const usedPct = opts.laneUsedPct ?? 0
  if (typeof usedPct !== 'number' || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) {
    blockers.push(`INVALID_LANE_USAGE: laneUsedPct=${String(usedPct)}`)
  } else {
    const remaining = 100 - usedPct
    if (usedPct >= policy.lanes.author.maxPercent) {
      blockers.push(`LANE_CAP_REACHED: lane ${policy.lanes.author.instanceId} used ${usedPct}% >= cap ${policy.lanes.author
        .maxPercent}% (hard stop; no failover)`)
    } else if (remaining <= policy.lanes.author.reservePercent) {
      blockers.push(`LANE_RESERVE_HIT: lane ${policy.lanes.author.instanceId} remaining ${remaining}% <= reserve ${policy.lanes.author.reservePercent}%`)
    }
  }

  const openPrs = opts.openPrs ?? 0
  if (typeof openPrs !== 'number' || !Number.isInteger(openPrs) || openPrs < 0) blockers.push(`INVALID_OPEN_PRS: openPrs=${String(openPrs)}`)
  else if (openPrs >= policy.maxOpenPrs) blockers.push(`WIP_CAP_REACHED: ${openPrs} open Familiar PR(s) >= cap ${policy.maxOpenPrs}`)

  const headroom = measureHeadroom(root, policy)
  for (const m of headroom) {
    if (m.status === 'fail' && !opts.allowDeflationOnly) {
      blockers.push(`HEADROOM_FAIL: ${m.name} at ${m.pct}% (${m.current}/${m.cap}${m.target ? ` in ${m.target}` : ''}) >= ${policy.headroom.failPct}%`)
    } else if (m.status === 'warn' || (m.status === 'fail' && opts.allowDeflationOnly)) {
      warnings.push(`HEADROOM_WARN: ${m.name} at ${m.pct}% (${m.current}/${m.cap}${m.target ? ` in ${m.target}` : ''})`)
    }
  }

  let scratchDir: string | null = null
  if (opts.scratchBase && opts.runId && opts.workerId) {
    const alloc = allocateDisjointScratch(opts.scratchBase, opts.runId, opts.workerId, { idempotentReuse: opts.idempotentScratch })
    if (!alloc.ok) blockers.push(alloc.error ?? 'SCRATCH_COLLISION')
    else scratchDir = alloc.dir
  }

  return { ok: blockers.length === 0, blockers, warnings, localHeadSha, originHeadSha, headroom, scratchDir }
}
