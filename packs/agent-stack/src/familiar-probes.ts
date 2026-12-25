// Familiar v1 real $0 engineering probes: failing verifyCmds, open GitHub issues, .siso/control-objectives.json, and .beads/issues.jsonl.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { FamiliarPolicy } from './familiar-policy.ts'
import type { ObjectiveCandidate } from './familiar-radar.ts'
import { asArray, asRecord, parseJson } from './parse-json.ts'
import { reportError } from './report-error.ts'

const CONTROL_OBJECTIVES_REL = '.siso/control-objectives.json'
const BEADS_ISSUES_REL = '.beads/issues.jsonl'

export type RawCandidate = Omit<ObjectiveCandidate, 'mergeProb' | 'emv'>
export type ProbeExec = (bin: string, args: string[], cwd: string, timeoutMs: number) => { status: number; stdout: string; stderr: string }

/** `estCost` is the EMV score's unitless effort weight (never money), authored here in tenths. */
export const effortTenths = (tenths: number): number => tenths / 10

const hasControlChars = (s: string) => /\p{Cc}/u.test(s)
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const defaultExec: ProbeExec = (bin, args, cwd, timeoutMs) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
  return { status: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** Probe 1: Run repo policy verifyCmds ($0 LLM tokens) and surface concrete failing tests/typechecks/lints first. */
export function probeVerifyFailures(
  repoDir: string,
  policy: FamiliarPolicy,
  opts: { exec?: ProbeExec | undefined; timeoutMs?: number } = {},
): RawCandidate[] {
  const root = resolve(repoDir)
  const exec = opts.exec ?? defaultExec
  const timeoutMs = opts.timeoutMs ?? 90_000
  const out: RawCandidate[] = []

  for (let i = 0; i < policy.verifyCmds.length; i++) {
    const cmd = policy.verifyCmds[i]
    if (!cmd || hasControlChars(cmd)) continue
    if (!opts.exec && /^(?:npm|pnpm|yarn|bun)\s/.test(cmd.trim()) && !existsSync(join(root, 'package.json'))) continue
    const r = exec('sh', ['-c', cmd], root, timeoutMs)
    if (r.status === 0) continue
    const combined = `${r.stdout}\n${r.stderr}`.trim()
    const pathMatches = [...combined.matchAll(/(?:^|[\s('"`])((?:src|packages|bin|lib|app|test|tests)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)/g)]
      .map((m) => m[1] ?? '')
      .filter((p) => !p.includes('..'))
    const files = [...new Set(pathMatches)].slice(0, 6)
    const errLines = combined.split('\n').map((l) => l.trim()).filter((l) => /(?:FAIL|Error|ERR_|AssertionError|✖|TS\d{4}|syntax error)/i.test(l))
    const snippet = (errLines.length > 0 ? errLines : combined.split('\n').map((l) => l.trim()).filter(Boolean)).slice(0, 3).join(' | ').slice(0, 260)
    const dir = files[0]?.includes('/') ? dirname(files[0]) : '.'
    out.push({
      id: `verify-fail-${i + 1}`,
      category: 'verify-failure',
      title: `Fix failing verify check (${cmd.slice(0, 48)})`,
      dir,
      files,
      redCmd: cmd,
      impact: 10,
      estCost: effortTenths(25),
      reviewPenalty: 1.1,
      evidence: `exit ${r.status}: ${snippet || 'verify command exited non-zero'}`,
    })
  }
  return out
}

/** Probe 2: Pull open GitHub issues labeled `familiar` (graceful no-op if offline, unauthenticated, or no remote). */
export function probeGithubIssues(
  repoDir: string,
  policy: FamiliarPolicy,
  opts: { exec?: ProbeExec | undefined; label?: string; limit?: number } = {},
): RawCandidate[] {
  const root = resolve(repoDir)
  const exec = opts.exec ?? defaultExec
  const label = opts.label ?? 'familiar'
  const limit = opts.limit ?? 20
  if (!opts.exec) {
    const rem = defaultExec('git', ['remote', 'get-url', 'origin'], root, 5_000)
    if (rem.status !== 0 || !/github\.com[:/]/i.test(rem.stdout)) return []
  }
  const r = exec('gh', ['issue', 'list', '--label', label, '--state', 'open', '--limit', String(limit), '--json', 'number,title,body,labels'], root, 15_000)
  if (r.status !== 0 || !r.stdout.trim()) return []
  let parsed: unknown
  try { parsed = parseJson(r.stdout) } catch { return [] }
  if (!Array.isArray(parsed)) return []

  const out: RawCandidate[] = []
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as { number?: unknown; title?: unknown; body?: unknown }
    if (typeof item.number !== 'number' || !Number.isInteger(item.number) || item.number <= 0) continue
    if (typeof item.title !== 'string' || !item.title.trim()) continue
    const body = typeof item.body === 'string' ? item.body : ''
    const fileHints = [...body.matchAll(/(?:^|[\s`('"])((?:src|packages|bin|lib|app|test|tests|skills|spells)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)/g)]
      .map((m) => m[1] ?? '')
      .filter((p) => !p.includes('..'))
    const files = [...new Set(fileHints)].slice(0, 6)
    const dir = files[0]?.includes('/') ? dirname(files[0]) : '.'
    out.push({
      id: `gh-issue-${item.number}`,
      category: 'github-issue',
      title: `Resolve #${item.number}: ${item.title.trim().slice(0, 96)}`,
      dir,
      files,
      redCmd: policy.verifyCmds[0] ?? 'npm test',
      impact: 9,
      estCost: 3,
      reviewPenalty: 1.15,
      evidence: `GitHub issue #${item.number} (label:${label})${body ? `: ${body.replace(/\s+/g, ' ').trim().slice(0, 180)}` : ''}`,
    })
  }
  return out
}

/** Probe 3: Read repo-local `.siso/control-objectives.json` and open `.beads/issues.jsonl` items. */
export function probeControlObjectives(repoDir: string, policy: FamiliarPolicy): RawCandidate[] {
  const root = resolve(repoDir)
  const out: RawCandidate[] = []
  const defaultVerify = policy.verifyCmds[0] ?? 'npm test'

  const ctrlPath = join(root, CONTROL_OBJECTIVES_REL)
  if (existsSync(ctrlPath) && !lstatSync(ctrlPath).isSymbolicLink() && lstatSync(ctrlPath).isFile()) {
    try {
      const parsed = parseJson(readFileSync(ctrlPath, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : asArray(asRecord(parsed)['objectives'])
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const item = asRecord(raw)
        if (item['status'] === 'done' || item['status'] === 'closed' || item['status'] === 'parked') continue
        if (typeof item['id'] !== 'string' || !item['id'].trim() || typeof item['title'] !== 'string' || !item['title'].trim()) continue
        const redCmd = typeof item['redCmd'] === 'string' && item['redCmd'].trim() && !hasControlChars(item['redCmd']) ? item['redCmd'].trim() : defaultVerify
        out.push({
          id: `ctrl-${item['id'].trim()}`,
          category: 'control-objective',
          title: item['title'].trim().slice(0, 120),
          dir: typeof item['dir'] === 'string' && item['dir'].trim() ? item['dir'].trim() : '.',
          files: Array.isArray(item['files']) ? item['files'].filter((x): x is string => typeof x === 'string') : [],
          redCmd,
          impact: typeof item['impact'] === 'number' && Number.isFinite(item['impact']) ? clamp(item['impact'], 0.1, 100) : 8.5,
          estCost: typeof item['estCost'] === 'number' && Number.isFinite(item['estCost']) ? clamp(item['estCost'], 0.1, 100) : 3,
          reviewPenalty: 1.15,
          evidence: typeof item['evidence'] === 'string' && item['evidence'].trim() ? item['evidence'].trim().slice(0, 220) : `from ${CONTROL_OBJECTIVES_REL}`,
        })
      }
    } catch (error) { reportError(`${CONTROL_OBJECTIVES_REL} ignored`, error) }
  }

  const beadsPath = join(root, BEADS_ISSUES_REL)
  if (existsSync(beadsPath) && !lstatSync(beadsPath).isSymbolicLink() && lstatSync(beadsPath).isFile()) {
    for (const line of readFileSync(beadsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const b = asRecord(parseJson(line))
        if (typeof b['id'] !== 'string' || typeof b['title'] !== 'string') continue
        if (b['status'] === 'closed' || b['status'] === 'done' || b['status'] === 'archived') continue
        const labels = Array.isArray(b['labels']) ? b['labels'].filter((l): l is string => typeof l === 'string') : []
        const prio = typeof b['priority'] === 'number' && Number.isFinite(b['priority']) ? b['priority'] : 2
        if (!labels.includes('familiar') && prio > 1) continue
        out.push({
          id: `bead-${b['id'].trim()}`,
          category: 'control-objective',
          title: `Bead ${b['id'].trim()}: ${b['title'].trim().slice(0, 96)}`,
          dir: '.',
          files: [],
          redCmd: defaultVerify,
          impact: prio === 0 ? 9.5 : 8.5,
          estCost: 3,
          reviewPenalty: 1.15,
          evidence: `beads issue ${b['id']} (P${prio}${labels.length ? `, labels=${labels.join(',')}` : ''})${typeof b['description'] === 'string'
            && b['description'] ? `: ${b['description'].replace(/\s+/g, ' ').slice(0, 140)}` : ''}`,
        })
      } catch (error) { reportError(`${BEADS_ISSUES_REL}: corrupt bead line skipped`, error) }
    }
  }
  return out
}
