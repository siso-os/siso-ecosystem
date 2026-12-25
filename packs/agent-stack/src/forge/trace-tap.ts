// src/forge/trace-tap.ts — Passive append-only trace tap & <5ms PreToolUse discovery nudge matcher.
// Scrubs secret/unsafe tokens before logging and matches recurring ad-hoc bash pipelines to $0 registered buttons.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { checkUnsafeToken, loadRegistryIndex, type IndexEntry } from './forge-abi.ts'
import { isRecord, tryParseJson } from '../parse-json.ts'

const TRACE_TAP_SCHEMA = 'siso.trace-tap/1'
const PRETOOL_NUDGE_SCHEMA = 'siso.pretool-nudge/1'

export interface PassiveTraceEntry {
  readonly schema?: typeof TRACE_TAP_SCHEMA; readonly ts: string; readonly runId: string; readonly spell: string
  readonly seq: number; readonly kind: 'bash' | 'check' | 'tool' | 'edit' | 'hook'
  readonly command?: string | null; readonly argv?: readonly string[] | null
  readonly exitCode: number; readonly passed: boolean; readonly wallMs?: number | undefined; readonly tokens?: number | undefined; readonly scrubbed?: boolean
}

export interface NudgeRule {
  readonly id: string; readonly command: string; readonly patterns: readonly RegExp[]
  readonly savedTokensEst: number; readonly reason: string
}

const BUILTIN_NUDGE_RULES: readonly NudgeRule[] = [
  {
    id: 'repo-xray', command: 'siso-cast repo-xray --repo . --json', savedTokensEst: 1800,
    reason: 'ad-hoc git status + log + repo orientation pipeline',
    patterns: [
      /\bgit\s+status\b.*\bgit\s+log\b/i,
      /\bgit\s+rev-parse\b.*\bgit\s+status\b/i,
      /\bcat\s+package\.json\b.*\bgit\s+status\b/i,
      /\bgit\s+status\s+--short\b.*&&.*\b(?:ls|git\s+log)\b/i,
    ],
  },
  {
    id: 'pr-preflight', command: 'siso-cast pr-preflight --repo . --base origin/main --json', savedTokensEst: 2400,
    reason: 'ad-hoc PR diff / leak / slop preflight check',
    patterns: [
      /\bgit\s+diff\b.*(?:--name-only|--numstat)\b/i,
      /\bgit\s+rev-list\s+--left-right\b/i,
      /\bgit\s+diff\b.*\|\s*(?:rg|grep)\b/i,
    ],
  },
  {
    id: 'lounge-pulse', command: 'siso-cast lounge-pulse --topic "<topic>" --limit 5 --json', savedTokensEst: 3200,
    reason: 'ad-hoc Ideas Lounge / World Spellbook / GQ Atlas scan',
    patterns: [/\b(?:lounge\.sqlite|world-spellbook\.sqlite|moonshot-questions\.jsonl)\b/i, /\bpython3\b.*ideas-lounge/i],
  },
  {
    id: 'stdout-diet', command: 'siso-stdout-diet --budget-bytes 4096 -- <cmd...>', savedTokensEst: 8000,
    reason: 'manual output truncation pipeline risking lost error lines',
    patterns: [/\|\s*(?:head|tail)\s+-n\s+\d{2,}/i, /\b(?:npm\s+test|pytest|cargo\s+test)\b.*\|\s*(?:tail|head|grep)\b/i],
  },
  {
    id: 'bin-sync', command: 'siso-bin-sync --dry-run --json', savedTokensEst: 4000,
    reason: 'manual ~/.local/bin shim inspection or sync',
    patterns: [/\bls\s+(?:-la?\s+)?~\/\.local\/bin\b/i, /\bfind\s+~\/Projects\/\*\/bin\b/i, /\breadlink\b.*\.local\/bin/i],
  },
  {
    id: 'bullshit-detector', command: 'node bin/siso-bullshit-detector.ts <path> --json', savedTokensEst: 1500,
    reason: 'manual hype/slop regex grep on markdown',
    patterns: [/\b(?:rg|grep)\b.*(?:100x|10x|revolutionary|mock)/i],
  },
]

function redactSecretArgs(tokens: readonly string[]): { safe: string[]; scrubbed: boolean } {
  let scrubbed = false
  const safe = tokens.map((tok) => {
    const bad = checkUnsafeToken(tok, { allowAbsolute: true })
    if (bad && bad.includes('secret')) { scrubbed = true; return '<REDACTED_SECRET>' }
    if (/(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/.test(tok)) {
      scrubbed = true; return '<REDACTED_TOKEN>'
    }
    return tok
  })
  return { safe, scrubbed }
}

/** Append one sanitized passive trace entry to JSONL. */
export function appendTraceTap(tracePath: string, entry: Omit<PassiveTraceEntry, 'schema' | 'ts' | 'scrubbed'> & { ts?: string }): PassiveTraceEntry {
  const abs = resolve(tracePath)
  mkdirSync(dirname(abs), { recursive: true })
  let scrubbed = false
  let safeArgv = entry.argv ? [...entry.argv] : null
  if (safeArgv) { const r = redactSecretArgs(safeArgv); safeArgv = r.safe; scrubbed = scrubbed || r.scrubbed }
  let safeCmd = entry.command ?? null
  if (safeCmd) { const r = redactSecretArgs(safeCmd.split(/\s+/)); if (r.scrubbed) { safeCmd = r.safe.join(' '); scrubbed = true } }
  const row: PassiveTraceEntry = {
    schema: TRACE_TAP_SCHEMA, ts: entry.ts ?? new Date().toISOString(), runId: entry.runId, spell: entry.spell, seq: entry.seq, kind: entry.kind,
    ...(safeCmd !== null ? { command: safeCmd } : {}), ...(safeArgv !== null ? { argv: safeArgv } : {}),
    exitCode: entry.exitCode, passed: entry.passed,
    ...(entry.wallMs !== undefined ? { wallMs: entry.wallMs } : {}),
    ...(entry.tokens !== undefined ? { tokens: entry.tokens } : {}),
    ...(scrubbed ? { scrubbed: true } : {}),
  }
  appendFileSync(abs, `${JSON.stringify(row)}\n`, 'utf8')
  return row
}

const isPassiveTraceEntry = (v: unknown): v is PassiveTraceEntry => isRecord(v) && typeof v['runId'] === 'string' && typeof v['spell'] === 'string'

export function readTraceTap(tracePath: string): PassiveTraceEntry[] {
  const abs = resolve(tracePath)
  if (!existsSync(abs)) return []
  const out: PassiveTraceEntry[] = []
  for (const line of readFileSync(abs, 'utf8').split('\n')) {
    if (!line.trim()) continue
    // A torn line parses to undefined and is skipped.
    const row = tryParseJson(line)
    if (isPassiveTraceEntry(row)) out.push(row)
  }
  return out
}

export interface PretoolNudgeReport {
  readonly schema: typeof PRETOOL_NUDGE_SCHEMA; readonly ok: true; readonly matched: boolean; readonly cmd: string; readonly nudge: string | null
  readonly suggestion: { readonly id: string; readonly command: string; readonly tier: 'T0-cantrip'; readonly savedTokensEst: number; readonly score: number;
    readonly reason: string } | null
  readonly wallMs: number; readonly tokens: 0; readonly costUsd: 0
}

function scoreRegistryEntry(cmdLower: string, entry: IndexEntry): { score: number; reason: string } {
  let score = 0
  const reasons: string[] = []
  const idWords = entry.id.split('-').filter((w) => w.length >= 3)
  if (cmdLower.includes(entry.id)) { score += 10; reasons.push(`id:${entry.id}`) }
  for (const trig of entry.triggers) { const tl = trig.toLowerCase();
    if (tl.length >= 4 && cmdLower.includes(tl)) { score += 8; reasons.push(`trigger:${trig}`) } }
  const matchedWords = idWords.filter((w) => cmdLower.includes(w))
  if (idWords.length > 0 && matchedWords.length === idWords.length) { score += 6; reasons.push(`tokens:${matchedWords.join('+')}`) }
  return { score, reason: reasons.join(', ') }
}

/** Match an ad-hoc shell command against registered $0 buttons + builtin patterns in <5ms. */
export function pretoolNudge(opts: { cmd: string; registryDir?: string | undefined }): PretoolNudgeReport {
  const t0 = performance.now()
  const cmd = opts.cmd.trim(), cmdLower = cmd.toLowerCase()
  if (/^\s*(?:siso-cast|siso-forge|siso-stdout-diet|siso-bin-sync|siso-bullshit-detector)\b/.test(cmd)) {
    return { schema: PRETOOL_NUDGE_SCHEMA, ok: true, matched: false, cmd, nudge: null, suggestion: null, wallMs: Number((performance.now() - t0).toFixed(3)),
      tokens: 0, costUsd: 0 }
  }
  let best: PretoolNudgeReport['suggestion'] = null
  if (opts.registryDir && existsSync(resolve(opts.registryDir))) {
    for (const s of loadRegistryIndex(opts.registryDir).scripts) {
      const { score, reason } = scoreRegistryEntry(cmdLower, s)
      if (score >= 6 && (!best || score > best.score)) {
        best = { id: s.id, command: `siso-cast ${s.id} --registry ${opts.registryDir} --json`, tier: 'T0-cantrip', savedTokensEst: s.savedTokensEst, score,
          reason: `registered button match (${reason})` }
      }
    }
  }
  for (const rule of BUILTIN_NUDGE_RULES) {
    if (rule.patterns.some((re) => re.test(cmd)) && (!best || 9 > best.score)) {
      best = { id: rule.id, command: rule.command, tier: 'T0-cantrip', savedTokensEst: rule.savedTokensEst, score: 9, reason: rule.reason }
    }
  }
  const nudge = best ? `TIP ($0 T0-cantrip): replace ad-hoc bash with \`${best.command}\` (~${best.savedTokensEst} tok saved; ${best.reason})` : null
  return { schema: PRETOOL_NUDGE_SCHEMA, ok: true, matched: best !== null, cmd, nudge, suggestion: best, wallMs: Number((performance.now() - t0).toFixed(3)),
    tokens: 0, costUsd: 0 }
}
