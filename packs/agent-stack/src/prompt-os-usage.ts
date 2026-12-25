// src/prompt-os-usage.ts — Append-only Prompts OS invocation log, history scanner, and adoption report.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { scanForLeaks } from './leak.ts'
import { buildLeaderboard, type LeaderboardRow, type PromptReceipt } from './prompt-os-receipts.ts'
import type { BrickRole, PromptsCatalog } from './prompt-os-types.ts'
import { must } from './must.ts'
import { isRecord, tryParseJson } from './parse-json.ts'

export const USAGE_SCHEMA = 'siso.prompt-usage/1'
export const USAGE_REPORT_SCHEMA = 'siso.prompt-usage-report/1'
export type UsageChannel = 'cli' | 'mcp'

export interface PromptUsageEvent {
  readonly schema: typeof USAGE_SCHEMA
  readonly timestamp: string
  readonly missionIds: readonly string[]
  readonly brickIds: readonly string[]
  readonly repo: string | null
  readonly channel: UsageChannel
  readonly charCount: number
}

export interface HistoryScanSummary {
  readonly filesScanned: number
  readonly transcriptMatches: number
  readonly bySignal: { readonly promptsOs: number; readonly sisoPrompt: number; readonly spellExecCompose: number }
  readonly missionMentions: Readonly<Record<string, number>>
}

export interface MissionAdoptionRow {
  readonly id: string
  readonly title: string
  readonly domain: string
  readonly source: string
  readonly invocations: number
  readonly cliInvocations: number
  readonly mcpInvocations: number
  readonly historyMentions: number
  readonly runs: number
  readonly wins: number
  readonly winRate: number
  readonly prsMerged: number
  readonly baselineRuns: number
  readonly status: LeaderboardRow['status']
  readonly spawned: boolean
  readonly latestDelta: string | null
  readonly lastUsedAt: string | null
}

export interface PromptUsageReport {
  readonly schema: typeof USAGE_REPORT_SCHEMA
  readonly totalInvocations: number
  readonly totalCharsComposed: number
  readonly byChannel: { readonly cli: number; readonly mcp: number }
  readonly byMission: readonly { readonly id: string; readonly title: string; readonly count: number; readonly cli: number; readonly mcp: number;
    readonly lastUsedAt: string | null }[]
  readonly byBrick: readonly { readonly id: string; readonly title: string; readonly role: BrickRole; readonly count: number }[]
  readonly byRepo: readonly { readonly repo: string; readonly count: number }[]
  readonly history: HistoryScanSummary | null
  readonly coverage: {
    readonly totalMissions: number
    readonly spawnedMissions: number
    readonly unspawnedMissions: number
    readonly provenMissions: number
    readonly measuredMissions: number
    readonly untestedMissions: number
    readonly coverageLabel: string
    readonly totalReceipts: number
    readonly totalPrsShipped: number
    readonly overallWinRate: number
  }
  readonly missions: readonly MissionAdoptionRow[]
  readonly untestedMissionIds: readonly string[]
  readonly recent: readonly { readonly timestamp: string; readonly channel: UsageChannel; readonly repo: string | null; readonly missionIds: readonly string[];
    readonly brickCount: number; readonly charCount: number }[]
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.siso', 'dist', 'build', '__pycache__'])
const TEXT_EXTS = new Set(['.jsonl', '.json', '.md', '.txt', '.log', '.csv', '.tsv'])
const MAX_SCAN_FILES = 2000
const MAX_SCAN_DEPTH = 6
const MAX_SCAN_BYTES = 4 * 1024 * 1024

function sanitizeRepo(raw: string | null | undefined): string | null {
  if (!raw) return null
  const clean = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100)
  if (!clean) return null
  if (scanForLeaks(clean).length > 0) return '[redacted]'
  return clean
}

export function usageLogPath(stateDir?: string, env: Record<string, string | undefined> = process.env): string {
  const dir = resolve(stateDir ?? env['SISO_PROMPTS_STATE_DIR'] ?? env['SISO_SPELLS_STATE_DIR'] ?? '.siso')
  return join(dir, 'prompt-usage.jsonl')
}

export function recordUsage(
  input: Omit<PromptUsageEvent, 'schema' | 'timestamp'> & { timestamp?: string },
  opts: { stateDir?: string | undefined; env?: Record<string, string | undefined> } = {},
): PromptUsageEvent {
  if (input.channel !== 'cli' && input.channel !== 'mcp') throw new Error(`invalid channel "${String(input.channel)}"`)
  const event: PromptUsageEvent = {
    schema: USAGE_SCHEMA,
    timestamp: input.timestamp ?? new Date().toISOString(),
    missionIds: [...new Set(input.missionIds.filter(Boolean))],
    brickIds: [...new Set(input.brickIds.filter(Boolean))],
    repo: sanitizeRepo(input.repo),
    channel: input.channel,
    charCount: Math.max(0, Math.trunc(input.charCount || 0)),
  }
  const logFile = usageLogPath(opts.stateDir, opts.env)
  mkdirSync(dirname(logFile), { recursive: true })
  appendFileSync(logFile, JSON.stringify(event) + '\n', 'utf8')
  return event
}

const isPromptUsageEvent = (row: unknown): row is PromptUsageEvent =>
  isRecord(row) && row['schema'] === USAGE_SCHEMA && (row['channel'] === 'cli' || row['channel'] === 'mcp')

export function readUsage(opts: { stateDir?: string | undefined; env?: Record<string, string | undefined> } = {}): PromptUsageEvent[] {
  const logFile = usageLogPath(opts.stateDir, opts.env)
  if (!existsSync(logFile)) return []
  const out: PromptUsageEvent[] = []
  for (const line of readFileSync(logFile, 'utf8').split('\n')) {
    if (!line.trim()) continue
    // A torn trailing line parses to undefined and is skipped.
    const row = tryParseJson(line)
    if (isPromptUsageEvent(row)) out.push(row)
  }
  return out
}

export function scanHistoryDir(historyDir: string, catalog: PromptsCatalog): HistoryScanSummary {
  const root = resolve(historyDir)
  if (!existsSync(root)) throw new Error(`history dir not found: ${historyDir}`)
  let filesScanned = 0, transcriptMatches = 0, promptsOs = 0, sisoPrompt = 0, spellExecCompose = 0
  const missionMentions: Record<string, number> = {}
  const missionIds = catalog.missions.map((m) => m.id)

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || filesScanned >= MAX_SCAN_FILES) return
    let entries: string[]
    try { entries = readdirSync(dir) } catch { return }
    for (const name of entries) {
      if (filesScanned >= MAX_SCAN_FILES) break
      if (SKIP_DIRS.has(name)) continue
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { walk(full, depth + 1); continue }
      if (!st.isFile() || st.size === 0 || st.size > MAX_SCAN_BYTES) continue
      if (!TEXT_EXTS.has(extname(name).toLowerCase())) continue
      filesScanned++
      let text: string
      try { text = readFileSync(full, 'utf8') } catch { continue }
      const hitPromptsOs = /\bprompts-os\b/i.test(text)
      const hitSisoPrompt = /\bsiso-prompt\b/.test(text)
      const hitSpellExec = /spell_exec[^\n\r]{0,160}compose|"action"\s*:\s*"compose"|action:\s*'compose'/i.test(text)
      if (!hitPromptsOs && !hitSisoPrompt && !hitSpellExec) continue
      transcriptMatches++
      if (hitPromptsOs) promptsOs++
      if (hitSisoPrompt) sisoPrompt++
      if (hitSpellExec) spellExecCompose++
      for (const mid of missionIds) {
        if (text.includes(mid)) missionMentions[mid] = (missionMentions[mid] ?? 0) + 1
      }
    }
  }
  walk(root, 0)
  return { filesScanned, transcriptMatches, bySignal: { promptsOs, sisoPrompt, spellExecCompose }, missionMentions }
}

const STATUS_RANK: Record<LeaderboardRow['status'], number> = { proven: 3, measured: 2, untested: 1 }

export function buildUsageReport(
  catalog: PromptsCatalog,
  events: readonly PromptUsageEvent[],
  receipts: readonly PromptReceipt[],
  opts: { historyDir?: string | undefined } = {},
): PromptUsageReport {
  const history = opts.historyDir ? scanHistoryDir(opts.historyDir, catalog) : null
  const lb = buildLeaderboard(catalog, receipts)
  const lbByMission = new Map(lb.missions.map((r) => [r.id, r]))
  const byChannel = { cli: 0, mcp: 0 }
  const mStats = new Map<string, { count: number; cli: number; mcp: number; lastUsedAt: string | null }>()
  const bStats = new Map<string, number>()
  const rStats = new Map<string, number>()
  let totalCharsComposed = 0

  for (const ev of events) {
    byChannel[ev.channel]++
    totalCharsComposed += ev.charCount || 0
    if (ev.repo) rStats.set(ev.repo, (rStats.get(ev.repo) ?? 0) + 1)
    for (const mid of ev.missionIds) {
      const cur = mStats.get(mid) ?? { count: 0, cli: 0, mcp: 0, lastUsedAt: null }
      cur.count++; cur[ev.channel]++
      if (!cur.lastUsedAt || ev.timestamp > cur.lastUsedAt) cur.lastUsedAt = ev.timestamp
      mStats.set(mid, cur)
    }
    for (const bid of ev.brickIds) bStats.set(bid, (bStats.get(bid) ?? 0) + 1)
  }

  const missions: MissionAdoptionRow[] = catalog.missions.map((m) => {
    const inv = mStats.get(m.id) ?? { count: 0, cli: 0, mcp: 0, lastUsedAt: null }
    const row = must(lbByMission.get(m.id))
    const hMentions = history?.missionMentions[m.id] ?? 0
    const spawned = inv.count > 0 || row.runs > 0 || hMentions > 0
    return {
      id: m.id, title: m.title, domain: m.domain, source: m.source,
      invocations: inv.count, cliInvocations: inv.cli, mcpInvocations: inv.mcp, historyMentions: hMentions,
      runs: row.runs, wins: row.wins, winRate: row.winRate, prsMerged: row.prsMerged,
      baselineRuns: row.baselineRuns, status: row.status, spawned,
      latestDelta: row.latestDelta, lastUsedAt: inv.lastUsedAt,
    }
  }).toSorted((a, b) =>
    STATUS_RANK[b.status] - STATUS_RANK[a.status] || b.prsMerged - a.prsMerged || b.wins - a.wins ||
    b.invocations - a.invocations || b.historyMentions - a.historyMentions || a.id.localeCompare(b.id),
  )

  const spawnedMissions = missions.filter((m) => m.spawned).length
  const provenMissions = missions.filter((m) => m.status === 'proven').length
  const measuredMissions = missions.filter((m) => m.status === 'measured').length
  const untestedMissions = missions.filter((m) => m.status === 'untested').length
  const totalPrsShipped = receipts.reduce((s, r) => s + (r.prsMerged || 0), 0)
  const totalWins = receipts.filter((r) => r.outcome === 'win').length
  const overallWinRate = receipts.length ? Number((totalWins / receipts.length).toFixed(3)) : 0

  return {
    schema: USAGE_REPORT_SCHEMA, totalInvocations: events.length, totalCharsComposed, byChannel,
    byMission: [...mStats.entries()].map(([id, s]) => ({ id, title: catalog.missionById.get(id)?.title ?? id, ...s }))
      .toSorted((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
    byBrick: [...bStats.entries()].map(([id, count]) =>
      ({ id, title: catalog.brickById.get(id)?.title ?? id, role: catalog.brickById.get(id)?.role ?? 'objective', count }))
      .toSorted((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
    byRepo: [...rStats.entries()].map(([repo, count]) => ({ repo, count })).toSorted((a, b) => b.count - a.count || a.repo.localeCompare(b.repo)),
    history,
    coverage: {
      totalMissions: catalog.missions.length, spawnedMissions, unspawnedMissions: catalog.missions.length - spawnedMissions,
      provenMissions, measuredMissions, untestedMissions,
      coverageLabel: `${spawnedMissions} of ${catalog.missions.length} missions`,
      totalReceipts: receipts.length, totalPrsShipped, overallWinRate,
    },
    missions,
    untestedMissionIds: missions.filter((m) => m.status === 'untested').map((m) => m.id),
    recent: [...events].slice(-10).toReversed().map((e) => ({
      timestamp: e.timestamp, channel: e.channel, repo: e.repo, missionIds: e.missionIds, brickCount: e.brickIds.length, charCount: e.charCount,
    })),
  }
}
