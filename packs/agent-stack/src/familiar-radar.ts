// Familiar v1 Mergeability-Calibrated Objective Radar ($0 LLM tokens): Beta-Bernoulli PR posterior + real engineering probes.
import { appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { scanText } from './bullshit-detector.ts'
import { listRepoFiles } from './familiar-membrane.ts'
import type { FamiliarPolicy } from './familiar-policy.ts'
import { measureHeadroom, runGit, shellQuote } from './familiar-preflight.ts'
import { effortTenths, probeControlObjectives, probeGithubIssues, probeVerifyFailures, type ProbeExec, type RawCandidate } from './familiar-probes.ts'
import { asRecord, parseJson, stringOr, tryParseJson } from './parse-json.ts'
import { reportError } from './report-error.ts'
import { must } from './must.ts'

const PR_OUTCOMES_REL = '.familiar/pr-outcomes.jsonl'
const CUSTOM_OBJECTIVES_REL = '.familiar/objectives.json'

export type PrOutcome = { ts: string; prUrl: string; category: string; dir: string; outcome: 'merged' | 'closed' }

export type ObjectiveCategory =
  | 'verify-failure'
  | 'github-issue'
  | 'control-objective'
  | 'headroom-deflate'
  | 'unvaccinated-fix'
  | 'doc-bullshit'
  | 'boot-ablation'
  | 'custom-objective'

export type ObjectiveCandidate = {
  id: string
  category: ObjectiveCategory
  title: string
  dir: string
  files: string[]
  redCmd: string
  impact: number
  estCost: number
  reviewPenalty: number
  mergeProb: number
  emv: number
  evidence: string
}

export type RadarResult = {
  status: 'selected' | 'quiet-settle'
  objective: ObjectiveCandidate | null
  candidates: ObjectiveCandidate[]
  quietReason: string | null
}

const hasControlChars = (s: string) => /\p{Cc}/u.test(s)
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

export function loadPrOutcomes(repoDir: string): PrOutcome[] {
  const file = join(resolve(repoDir), PR_OUTCOMES_REL)
  if (!existsSync(file)) return []
  const out: PrOutcome[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    // A corrupt line parses to undefined and is skipped.
    const row = asRecord(tryParseJson(line))
    const { category, dir, outcome, prUrl } = row
    if (typeof category === 'string' && typeof dir === 'string' && (outcome === 'merged' || outcome === 'closed') && typeof prUrl === 'string') {
      out.push({ ts: stringOr(row['ts'], ''), prUrl, category, dir, outcome })
    }
  }
  return out
}

export function recordPrOutcome(repoDir: string, row: Omit<PrOutcome, 'ts'> & { now?: Date }): PrOutcome {
  if (row.outcome !== 'merged' && row.outcome !== 'closed') throw new Error('outcome must be merged | closed')
  const file = join(resolve(repoDir), PR_OUTCOMES_REL)
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  if (!lstatSync(dir).isDirectory()) throw new Error('invalid .familiar directory (symlink refused)')
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && !info.isFile()) throw new Error('invalid pr-outcomes ledger path')
  const entry: PrOutcome = {
    ts: (row.now ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z'),
    prUrl: row.prUrl.trim(),
    category: row.category.trim(),
    dir: row.dir.trim() || '.',
    outcome: row.outcome,
  }
  const fd = openSync(file, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  try { appendFileSync(fd, `${JSON.stringify(entry)}\n`) } finally { closeSync(fd) }
  return entry
}

/** Skeptical Beta(alpha=1, beta=2) posterior mean P(merge | category, dir) with category-level shrinkage. */
export function mergeProbability(outcomes: readonly PrOutcome[], category: string, dir: string): number {
  let merged = 0
  let total = 0
  for (const o of outcomes) {
    if (o.category !== category) continue
    const w = o.dir === dir ? 1 : 0.5
    total += w
    if (o.outcome === 'merged') merged += w
  }
  return Math.round(((1 + merged) / (3 + total)) * 1000) / 1000
}

export type ScanObjectivesOptions = {
  minEmv?: number | undefined
  lookbackDays?: number
  runVerifyProbe?: boolean
  includeGhIssues?: boolean
  probeExec?: ProbeExec
}

export function scanObjectives(repoDir: string, policy: FamiliarPolicy, opts: ScanObjectivesOptions = {}): RadarResult {
  const root = resolve(repoDir)
  const outcomes = loadPrOutcomes(root)
  const minEmv = opts.minEmv ?? policy.minEmv
  if (typeof minEmv !== 'number' || !Number.isFinite(minEmv) || minEmv < 0) throw new Error(`invalid minEmv: ${String(minEmv)}`)

  const familiarBin = shellQuote(join(ROOT, 'bin', 'siso-familiar.ts'))
  const bsBin = shellQuote(join(ROOT, 'bin', 'siso-bullshit-detector.ts'))
  const raw: RawCandidate[] = []

  // Real Engineering Signals 1-3: failing verifyCmds, open GitHub `familiar` issues, control-objectives & beads
  if (opts.runVerifyProbe !== false) raw.push(...probeVerifyFailures(root, policy, { exec: opts.probeExec }))
  if (opts.includeGhIssues !== false) raw.push(...probeGithubIssues(root, policy, { exec: opts.probeExec }))
  raw.push(...probeControlObjectives(root, policy))

  // Signal 4: 80%+ Budget-Headroom Deflation
  for (const m of measureHeadroom(root, policy)) {
    if (m.status === 'warn' || m.status === 'fail') {
      const target = m.target ?? '.'
      raw.push({
        id: `deflate-${m.name}`, category: 'headroom-deflate',
        title: `Deflate ${m.name} (${m.pct}% of cap${m.target ? `: ${m.target}` : ''})`,
        dir: target.includes('/') ? dirname(target) : '.', files: m.target ? [m.target] : [],
        redCmd: `node ${familiarBin} preflight . --allow-local-head --json`,
        impact: m.status === 'fail' ? 10 : 6, estCost: 2, reviewPenalty: 1.2,
        evidence: `${m.name}=${m.current}/${m.cap} (${m.pct}%)`,
      })
    }
  }

  // Signal 5: Recent `fix:` commits lacking tests -> add new regression test OR ScarVaccine
  const log = runGit(root, ['log', `--since=${opts.lookbackDays ?? 14}.days`, '--grep=^fix', '--pretty=format:__COMMIT__%H %s', '--name-only'])
  if (log.ok && log.stdout) {
    for (const block of log.stdout.split('__COMMIT__').filter(Boolean)) {
      const lines = block.trim().split('\n')
      const header = lines[0] ?? ''
      const sha = header.slice(0, 8)
      const subject = header.slice(41).trim()
      const files = lines.slice(1).map((l) => l.trim()).filter(Boolean)
      const codeFiles = files.filter((f) => /^(?:src|packages|bin|app|lib)\//.test(f) && !/\.test\.|\.spec\./.test(f))
      const testFiles = files.filter((f) => /(?:^|\/)tests?\/|\.test\.|\.spec\./.test(f))
      const vaccineRel = `vaccines/drafts/scar-${sha}.json`
      if (codeFiles.length > 0 && testFiles.length === 0 && !existsSync(join(root, vaccineRel))) {
        const wantsTest = policy.allowNewTests !== false
        raw.push({
          id: `scar-${sha}`, category: 'unvaccinated-fix',
          title: wantsTest
            ? `Add regression test (or ScarVaccine) for fix ${sha}: ${subject.slice(0, 60)}`
            : `Draft ScarVaccine ${vaccineRel} for fix ${sha}: ${subject.slice(0, 64)}`,
          dir: dirname(must(codeFiles[0])), files: wantsTest ? codeFiles.slice(0, 4) : [vaccineRel, ...codeFiles.slice(0, 4)],
          redCmd: wantsTest ? (policy.verifyCmds[0] ?? 'npm test') : `node ${familiarBin} vaccine-check ${shellQuote(vaccineRel)} --json`,
          impact: 7, estCost: 3, reviewPenalty: 1.25,
          evidence: `commit ${sha} modified ${codeFiles.join(', ')} with 0 test files`,
        })
      }
    }
  }

  // Signal 6 & 7: $0 Bullshit-detector scan + Turn-0 boot ablation candidates
  for (const rel of listRepoFiles(root)) {
    if (!hasControlChars(rel) && (rel === 'README.md' || /^(?:docs|skills|spells|packets)\/.*\.md$/.test(rel))) {
      const findings = scanText(readFileSync(join(root, rel), 'utf8'), rel)
      if (findings.length > 0) {
        raw.push({
          id: `bs-${rel.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`, category: 'doc-bullshit',
          title: `Clean ${findings.length} bullshit-detector finding(s) in ${rel}`,
          dir: rel.includes('/') ? dirname(rel) : '.', files: [rel],
          redCmd: `node ${bsBin} ${shellQuote(rel)}`,
          impact: 4, estCost: effortTenths(15), reviewPenalty: 1.4,
          evidence: findings.slice(0, 3).map((f) => `L${f.line}:${f.rule}:${f.match}`).join('; '),
        })
      }
    }
    if (/(?:^|\/)(?:AGENTS(?:\.[A-Za-z0-9_-]+)?\.md|CLAUDE\.md)$/i.test(rel)) {
      const bytes = statSync(join(root, rel)).size
      if (bytes >= policy.headroom.bootMaxBytes * 0.75) {
        raw.push({
          id: `ablate-${rel.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`, category: 'boot-ablation',
          title: `Subtractive ablation on ${rel} (${bytes}B / ${policy.headroom.bootMaxBytes}B cap)`,
          dir: rel.includes('/') ? dirname(rel) : '.', files: [rel],
          redCmd: policy.verifyCmds[0] ?? 'npm test',
          impact: 5, estCost: 2, reviewPenalty: 1.2,
          evidence: `${rel} uses ${Math.round((bytes / policy.headroom.bootMaxBytes) * 100)}% of Turn-0 boot budget`,
        })
      }
    }
  }

  // Signal 8: Repo-local custom objectives pack (.familiar/objectives.json)
  const customPath = join(root, CUSTOM_OBJECTIVES_REL)
  if (existsSync(customPath) && !lstatSync(customPath).isSymbolicLink()) {
    try {
      const parsed = parseJson(readFileSync(customPath, 'utf8'))
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const item = asRecord(entry)
          if (typeof item['id'] === 'string' && item['id'].trim() &&
              typeof item['title'] === 'string' && item['title'].trim() && typeof item['redCmd'] === 'string' &&
              item['redCmd'].trim() && !hasControlChars(item['redCmd'])) {
            raw.push({
              id: item['id'].trim(), category: 'custom-objective', title: item['title'].trim(),
              dir: typeof item['dir'] === 'string' && item['dir'].trim() ? item['dir'].trim() : '.',
              files: Array.isArray(item['files']) ? item['files'].filter((x): x is string => typeof x === 'string') : [],
              redCmd: item['redCmd'].trim(),
              impact: typeof item['impact'] === 'number' && Number.isFinite(item['impact']) ? clamp(item['impact'], 0.1, 100) : 6,
              estCost: typeof item['estCost'] === 'number' && Number.isFinite(item['estCost']) ? clamp(item['estCost'], 0.1, 100) : 3,
              reviewPenalty: 1.2, evidence: `custom objective from ${CUSTOM_OBJECTIVES_REL}`,
            })
          }
        }
      }
    } catch (error) { reportError(`${CUSTOM_OBJECTIVES_REL} ignored`, error) }
  }

  const scored: ObjectiveCandidate[] = raw
    .map((c) => {
      const mergeProb = mergeProbability(outcomes, c.category, c.dir)
      const emv = Math.round(((mergeProb * c.impact) / (c.estCost * c.reviewPenalty)) * 1000) / 1000
      return { ...c, mergeProb, emv }
    })
    .filter((c) => Number.isFinite(c.emv))
    .toSorted((a, b) => b.emv - a.emv || a.id.localeCompare(b.id))

  const top = scored[0] ?? null
  if (!top || top.emv < minEmv) {
    return {
      status: 'quiet-settle', objective: null, candidates: scored,
      quietReason: top
        ? `top candidate "${top.id}" EMV ${top.emv} < minEmv ${minEmv} (mergeProb=${top.mergeProb}); quiet-settling at $0`
        : 'no deterministic defects or objectives found; quiet-settling at $0',
    }
  }
  return { status: 'selected', objective: top, candidates: scored, quietReason: null }
}

export * from './familiar-preflight.ts'
export * from './familiar-probes.ts'
