// src/prompt-os.ts — SISO Prompts OS v1 search & mashup composer engine.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { scanText } from './bullshit-detector.ts'
import { sha256 } from './forge/forge-abi.ts'
import {
  COMPOSE_SCHEMA, BRICK_SLOTS, loadPromptsCatalog, verifyPromptsCatalogWith,
  type BrickRole, type ComposeRequest, type ComposedPrompt, type ConflictResolution,
  type Effort, type PromptMission, type PromptsCatalog, type SearchHit, type WorldHint,
} from './prompt-os-types.ts'
import { must } from './must.ts'
import { asRecord, parseJson, records, stringOr } from './parse-json.ts'

export * from './prompt-os-types.ts'
export * from './prompt-os-receipts.ts'
export * from './prompt-os-usage.ts'

const fills = (brick: { readonly role: BrickRole } | undefined, slot: BrickRole): boolean => brick?.role === slot

const ROLE_LABELS: Record<BrickRole, string> = {
  objective: 'Objective',
  evidence: 'Evidence First',
  topology: 'Execution Topology',
  gate: 'Verification & Falsifier Gate',
  contract: 'Output & Autonomy Contract',
}
const DEFAULT_MAX_CHARS = 3600
const tokenize = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1)

export function verifyPromptsCatalog(root: string = ROOT) {
  return verifyPromptsCatalogWith(root, (catalog, mid) => composePrompt(catalog, { missions: [mid] }))
}

export function searchPrompts(
  catalog: PromptsCatalog,
  query: string,
  opts: { domain?: string | undefined; kind?: 'mission' | 'brick' | undefined; role?: BrickRole | undefined; limit?: number } = {},
): SearchHit[] {
  const toks = tokenize(query)
  const limit = Math.min(Math.max(opts.limit ?? 12, 1), 50)
  const dom = opts.domain?.toLowerCase().trim()
  const scoreText = (id: string, hay: string, domains: readonly string[]) => {
    if (toks.length === 0) return dom && domains.includes(dom) ? 5 : 1
    let s = 0
    for (const t of toks) {
      if (id.includes(t)) s += 4
      if (domains.some((d) => d.includes(t))) s += 3
      if (hay.includes(t)) s += 1
    }
    return s
  }
  const hits: SearchHit[] = []
  if (!opts.kind || opts.kind === 'mission') {
    for (const m of catalog.missions) {
      if (dom && !m.domains.includes(dom) && m.domain !== dom) continue
      const hay = `${m.id} ${m.title} ${m.summary} ${m.domains.join(' ')} ${m.bricks.join(' ')} ${m.playbook.join(' ')} ${m.source} ${m.prLabel}`.toLowerCase()
      const s = scoreText(m.id, hay, m.domains)
      if (s > 0) hits.push({ kind: 'mission', id: m.id, title: m.title, domain: m.domain, domains: m.domains, effort: m.effort, source: m.source,
        summary: m.summary, score: s + 0.5 })
    }
  }
  if (!opts.kind || opts.kind === 'brick') {
    for (const b of catalog.bricks) {
      if (dom && !b.domains.includes(dom)) continue
      if (opts.role && b.role !== opts.role) continue
      const hay = `${b.id} ${b.title} ${b.summary} ${b.instruction} ${b.domains.join(' ')} ${b.tags.join(' ')} ${b.role} ${b.source}`.toLowerCase()
      const s = scoreText(b.id, hay, b.domains)
      if (s > 0) hits.push({ kind: 'brick', id: b.id, title: b.title, domain: b.domains[0] ?? 'general', domains: b.domains, role: b.role, source: b.source,
        summary: b.summary, score: s })
    }
  }
  return hits.toSorted((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit)
}

function queryWorldHints(query: string, env: Record<string, string | undefined> = process.env): WorldHint[] {
  const dirs = env['SISO_WORLD_SPELLBOOK_DIR']
    ? [resolve(env['SISO_WORLD_SPELLBOOK_DIR'])]
    : [join(homedir(), 'SISO_Workspace', '_data', 'world-spellbook'), join(homedir(), 'Projects', 'siso-people-graph-data', 'spellbooks')]
  const scriptPath = dirs.map((d) => join(d, 'query_spellbook.py')).find((p) => existsSync(p))
  const clean = query.replace(/[^a-zA-Z0-9 _-]/g, ' ').trim().slice(0, 80)
  if (!scriptPath || !clean) return []
  try {
    const raw = execFileSync('python3', [scriptPath, 'search', clean, '--kind', 'world_script', '--limit', '3', '--json'], {
      encoding: 'utf8', timeout: 8_000, maxBuffer: 1_000_000, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const parsed = parseJson(raw)
    const rows = records(Array.isArray(parsed) ? parsed : asRecord(parsed)['results'])
    return rows.slice(0, 3).filter((r) => r['name'] && r['key'])
      .map((r) => ({ kind: stringOr(r['kind'], 'world_script'), name: String(r['name']), key: String(r['key']) }))
  } catch { return [] }
}

function autoPickForGoal(catalog: PromptsCatalog, goal: string, domain?: string): { missions: string[]; bricks: string[] } {
  const topMission = searchPrompts(catalog, goal, { domain, kind: 'mission', limit: 1 })[0]
  if (topMission && topMission.score >= 3) return { missions: [topMission.id], bricks: [] }
  const picked: string[] = []
  for (const role of BRICK_SLOTS) {
    const hit = searchPrompts(catalog, goal, { domain, kind: 'brick', role, limit: 1 })[0]
    if (hit) picked.push(hit.id)
  }
  if (!picked.length && topMission) return { missions: [topMission.id], bricks: [] }
  if (!picked.some((id) => fills(catalog.brickById.get(id), 'contract'))) picked.push('con-auto-merge-safe-wins')
  if (!picked.some((id) => fills(catalog.brickById.get(id), 'gate'))) picked.push('gate-no-number-no-theory')
  return { missions: [], bricks: picked }
}

/** Mash together missions, atomic bricks, repo context, walls, and optional World Spellbook hints into one compact brief. */
export function composePrompt(catalog: PromptsCatalog, req: ComposeRequest): ComposedPrompt {
  const maxChars = Math.min(Math.max(req.maxChars ?? DEFAULT_MAX_CHARS, 800), 12000)
  let missionIds = [...(req.missions ?? [])].filter(Boolean)
  let explicitBricks = [...(req.bricks ?? [])].filter(Boolean)
  const dropSet = new Set((req.dropBricks ?? []).filter(Boolean))

  if (missionIds.length === 0 && explicitBricks.length === 0) {
    if (req.goal?.trim() || req.domain?.trim()) {
      const auto = autoPickForGoal(catalog, req.goal ?? req.domain ?? '', req.domain)
      missionIds = auto.missions; explicitBricks = auto.bricks
    } else throw new Error('compose requires at least one of --mission, --bricks, --goal, or --domain')
  }
  const missions: PromptMission[] = missionIds.map((mid) => {
    const m = catalog.missionById.get(mid)
    if (!m) throw new Error(`unknown mission "${mid}"`)
    return m
  })
  const orderedIds: string[] = []
  const addId = (id: string) => {
    if (dropSet.has(id)) return
    if (!catalog.brickById.has(id)) throw new Error(`unknown brick "${id}"`)
    if (!orderedIds.includes(id)) orderedIds.push(id)
  }
  for (const m of missions) for (const bid of m.bricks) addId(bid)
  for (const bid of explicitBricks) addId(bid)

  const conflictsResolved: ConflictResolution[] = []
  const keptIds: string[] = []
  for (const bid of orderedIds) {
    const b = must(catalog.brickById.get(bid))
    for (let i = keptIds.length - 1; i >= 0; i--) {
      const prevId = must(keptIds[i]), prev = must(catalog.brickById.get(prevId))
      if ((b.conflictsWith?.includes(prevId) ?? false) || (prev.conflictsWith?.includes(bid) ?? false)) {
        keptIds.splice(i, 1)
        conflictsResolved.push({ kept: bid, dropped: prevId, reason: `conflict resolved in favor of later brick "${bid}"` })
      }
    }
    keptIds.push(bid)
  }

  const selectedBricks = keptIds.map((id) => must(catalog.brickById.get(id)))
  const domainSet = new Set<string>(req.domain ? [req.domain.toLowerCase().trim()] : [])
  for (const m of missions) for (const d of m.domains) domainSet.add(d)
  for (const b of selectedBricks) for (const d of b.domains) domainSet.add(d)
  const domains = [...domainSet].toSorted()

  const effortOrder: Record<Effort, number> = { low: 1, medium: 2, high: 3 }
  const effort: Effort = req.effort ?? (missions.length
    ? missions.reduce<Effort>((acc, m) => (effortOrder[m.effort] > effortOrder[acc] ? m.effort : acc), 'medium') : 'medium')
  const prLabel = missions.length ? missions.map((m) => m.prLabel).join(' + ') : null
  const title = req.goal?.trim()
    ? (missions.length ? `${missions.map((m) => m.title).join(' + ')} — ${req.goal.trim()}` : req.goal.trim())
    : missions.length ? missions.map((m) => m.title).join(' + ') : selectedBricks.filter((b) => fills(b, 'objective')).map((b) => b.title).join(' + ')
      || 'Composed Super-Task'
  const id = (missions.length ? missions.map((m) => m.id).join('+') : req.domain ?? 'custom').toLowerCase().replace(/[^a-z0-9+_-]+/g, '-').slice(0, 64)
  const walls = (req.walls ?? []).map((w) => w.trim()).filter(Boolean)
  const worldHints = req.withWorld ? queryWorldHints([req.goal ?? '', req.domain ?? '', ...missions.map((m) => m.title)].join(' '), req.env) : []

  const lines: string[] = [`# Super-Task Brief: ${title}`]
  const metaParts = [
    ...(req.repo ? [`Repo: \`${req.repo}\``] : []),
    `Effort: \`${effort}\``,
    ...(prLabel ? [`PR Label: \`${prLabel}\``] : []),
    ...(domains.length ? [`Domains: ${domains.slice(0, 5).join(', ')}`] : []),
  ]
  lines.push(metaParts.join(' · '))
  if (req.goal?.trim()) lines.push('', `**Mission Goal:** ${req.goal.trim()}`)
  if (walls.length) { lines.push('', '## Hard Walls'); for (const w of walls) lines.push(`- ${w}`) }
  for (const role of BRICK_SLOTS) {
    const group = selectedBricks.filter((b) => b.role === role)
    if (!group.length) continue
    lines.push('', `## ${ROLE_LABELS[role]}`)
    for (const b of group) lines.push(`- **${b.title}** (\`${b.id}\`): ${b.instruction}`)
  }
  const playbookLines = [...new Set(missions.flatMap((m) => m.playbook))]
  if (playbookLines.length) { lines.push('', '## Domain Playbook'); for (const p of playbookLines) lines.push(`- ${p}`) }
  if (worldHints.length) { lines.push('', '## World Spellbook Pointers'); for (const h of worldHints) lines.push(`- [${h.kind}] ${h.name} (\`${h.key}\`)`) }

  let prompt = lines.join('\n').trim() + '\n'
  let truncated = false
  if (prompt.length > maxChars) {
    truncated = true
    prompt = prompt.slice(0, Math.max(0, maxChars - 36)).trimEnd() + '\n\n[trimmed to prompt-tax budget]\n'
  }
  return {
    schema: COMPOSE_SCHEMA, id, title, domains, effort, prLabel,
    sourceMissions: missions.map((m) => m.id),
    bricks: selectedBricks.map((b) => ({ id: b.id, role: b.role, title: b.title })),
    conflictsResolved, worldHints, repo: req.repo ?? null, walls, prompt,
    chars: prompt.length, maxChars, truncated, estimatedTokens: Math.ceil(prompt.length / 4),
    promptSha256: sha256(prompt), antiSlopFindings: scanText(prompt, '<composed>').length,
  }
}

export { loadPromptsCatalog }
