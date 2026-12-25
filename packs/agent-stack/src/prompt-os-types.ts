// src/prompt-os-types.ts — Schemas, interfaces, catalog loader, and fail-closed verifier for SISO Prompts OS.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './brand.ts'
import { scanText } from './bullshit-detector.ts'
import { KEBAB_RE } from './forge/forge-abi.ts'
import { scanForLeaks } from './leak.ts'
import { asRecord, parseJson } from './parse-json.ts'

const BRICKS_SCHEMA = 'siso.prompt-bricks/1'
const MISSIONS_SCHEMA = 'siso.prompt-missions/1'
export const COMPOSE_SCHEMA = 'siso.prompt-compose/1'
export const RECEIPT_SCHEMA = 'siso.prompt-receipt/1'

export const BRICK_SLOTS = ['objective', 'evidence', 'topology', 'gate', 'contract'] as const
export type BrickRole = (typeof BRICK_SLOTS)[number]
export type Effort = 'low' | 'medium' | 'high'
export type Outcome = 'win' | 'neutral' | 'fail'

export interface PromptBrick {
  readonly id: string; readonly role: BrickRole; readonly title: string
  readonly domains: readonly string[]; readonly summary: string; readonly instruction: string
  readonly tags: readonly string[]; readonly source: string; readonly conflictsWith?: readonly string[]
}

export interface PromptMission {
  readonly id: string; readonly title: string; readonly domain: string
  readonly domains: readonly string[]; readonly source: string; readonly sourceUrl?: string
  readonly effort: Effort; readonly prLabel: string; readonly summary: string
  readonly bricks: readonly string[]; readonly playbook: readonly string[]
}

export interface PromptsCatalog {
  readonly root: string; readonly bricks: readonly PromptBrick[]; readonly missions: readonly PromptMission[]
  readonly brickById: ReadonlyMap<string, PromptBrick>; readonly missionById: ReadonlyMap<string, PromptMission>
  readonly domains: readonly string[]
}

export interface SearchHit {
  readonly kind: 'mission' | 'brick'; readonly id: string; readonly title: string
  readonly domain: string; readonly domains: readonly string[]; readonly role?: BrickRole
  readonly effort?: Effort; readonly source: string; readonly summary: string; readonly score: number
}

export interface ComposeRequest {
  readonly missions?: readonly string[]; readonly bricks?: readonly string[]; readonly dropBricks?: readonly string[]
  readonly goal?: string | undefined; readonly domain?: string | undefined; readonly repo?: string | undefined; readonly walls?: readonly string[]
  readonly effort?: Effort | undefined; readonly maxChars?: number | undefined; readonly withWorld?: boolean
  readonly env?: Record<string, string | undefined>
}

export interface ConflictResolution { readonly kept: string; readonly dropped: string; readonly reason: string }
export interface WorldHint { readonly kind: string; readonly name: string; readonly key: string }

export interface ComposedPrompt {
  readonly schema: typeof COMPOSE_SCHEMA; readonly id: string; readonly title: string
  readonly domains: readonly string[]; readonly effort: Effort; readonly prLabel: string | null
  readonly sourceMissions: readonly string[]; readonly bricks: readonly { id: string; role: BrickRole; title: string }[]
  readonly conflictsResolved: readonly ConflictResolution[]; readonly worldHints: readonly WorldHint[]
  readonly repo: string | null; readonly walls: readonly string[]; readonly prompt: string
  readonly chars: number; readonly maxChars: number; readonly truncated: boolean
  readonly estimatedTokens: number; readonly promptSha256: string; readonly antiSlopFindings: number
}

export interface VerifyFinding { readonly code: string; readonly where: string; readonly msg: string }

function loadJsonPacks<T>(dir: string, fallbackFile: string, schema: string, key: 'bricks' | 'missions'): T[] {
  const files: string[] = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted().map((f) => join(dir, f))
    : existsSync(fallbackFile) ? [fallbackFile] : []
  if (!files.length) throw new Error(`no ${key} catalog files found in ${dir}`)
  const out: T[] = []
  for (const f of files) {
    const doc = asRecord(parseJson(readFileSync(f, 'utf8')))
    if (doc['schema'] !== schema || !Array.isArray(doc[key])) throw new Error(`invalid ${key} file at ${f}`)
    out.push(...(doc[key] as T[]))
  }
  return out
}

export function loadPromptsCatalog(root: string = ROOT): PromptsCatalog {
  const bricks = loadJsonPacks<PromptBrick>(join(root, 'prompts', 'bricks'), join(root, 'prompts', 'bricks.json'), BRICKS_SCHEMA, 'bricks')
  const missions = loadJsonPacks<PromptMission>(join(root, 'prompts', 'missions'), join(root, 'prompts', 'missions.json'), MISSIONS_SCHEMA, 'missions')
  const brickById = new Map<string, PromptBrick>()
  for (const b of bricks) brickById.set(b.id, b)
  const missionById = new Map<string, PromptMission>()
  for (const m of missions) missionById.set(m.id, m)
  const domainSet = new Set<string>()
  for (const b of bricks) for (const d of b.domains) domainSet.add(d)
  for (const m of missions) { domainSet.add(m.domain); for (const d of m.domains) domainSet.add(d) }
  return { root, bricks, missions, brickById, missionById, domains: [...domainSet].toSorted() }
}

export function verifyPromptsCatalogWith(
  root: string,
  checkBudget: (catalog: PromptsCatalog, missionId: string) => { truncated: boolean; maxChars: number },
): { ok: boolean; bricks: number; missions: number; domains: number; findings: VerifyFinding[] } {
  const findings: VerifyFinding[] = []
  let catalog: PromptsCatalog
  try { catalog = loadPromptsCatalog(root) } catch (e) {
    return { ok: false, bricks: 0, missions: 0, domains: 0, findings: [{ code: 'LOAD_ERROR', where: 'prompts/', msg: (e as Error).message }] }
  }
  const seenBricks = new Set<string>()
  for (const b of catalog.bricks) {
    if (!KEBAB_RE.test(b.id)) findings.push({ code: 'BAD_ID', where: `brick:${b.id}`, msg: 'id must be kebab-case' })
    if (seenBricks.has(b.id)) findings.push({ code: 'DUPLICATE_ID', where: `brick:${b.id}`, msg: 'duplicate brick id' })
    seenBricks.add(b.id)
    if (!BRICK_SLOTS.includes(b.role)) findings.push({ code: 'BAD_ROLE', where: `brick:${b.id}`, msg: `invalid role ${b.role}` })
    if (!b.domains.length) findings.push({ code: 'NO_DOMAIN', where: `brick:${b.id}`, msg: 'brick needs at least one domain' })
    if (b.instruction.length > 420) findings.push({ code: 'PROMPT_TAX', where: `brick:${b.id}`, msg: `instruction ${b.instruction.length} chars > 420 cap` })
    for (const bs of scanText(`${b.title}\n\n${b.summary}\n\n${b.instruction}`, `brick:${b.id}`)) {
      findings.push({ code: `BS_${bs.rule.toUpperCase()}`, where: `brick:${b.id}`, msg: `${bs.rule}: "${bs.match}"` })
    }
    for (const leak of scanForLeaks(JSON.stringify(b))) findings.push({ code: 'LEAK', where: `brick:${b.id}`, msg: `${leak.kind}/${leak.rule} ${leak.sample}` })
  }
  for (const b of catalog.bricks) {
    for (const c of b.conflictsWith ?? []) {
      if (!catalog.brickById.has(c)) findings.push({ code: 'DANGLING_CONFLICT', where: `brick:${b.id}`, msg: `unknown conflictsWith "${c}"` })
    }
  }
  const seenMissions = new Set<string>()
  for (const m of catalog.missions) {
    if (!KEBAB_RE.test(m.id)) findings.push({ code: 'BAD_ID', where: `mission:${m.id}`, msg: 'id must be kebab-case' })
    if (seenMissions.has(m.id)) findings.push({ code: 'DUPLICATE_ID', where: `mission:${m.id}`, msg: 'duplicate mission id' })
    seenMissions.add(m.id)
    if (!m.bricks.length) findings.push({ code: 'EMPTY_MISSION', where: `mission:${m.id}`, msg: 'mission needs at least one brick' })
    const slotsPresent = new Set<BrickRole>()
    for (const bid of m.bricks) {
      const brick = catalog.brickById.get(bid)
      if (!brick) findings.push({ code: 'DANGLING_BRICK', where: `mission:${m.id}`, msg: `unknown brick "${bid}"` })
      else slotsPresent.add(brick.role)
    }
    if (!slotsPresent.has('objective')) findings.push({ code: 'MISSING_ROLE', where: `mission:${m.id}`, msg: 'mission lacks an objective brick' })
    if (!slotsPresent.has('contract')) findings.push({ code: 'MISSING_ROLE', where: `mission:${m.id}`, msg: 'mission lacks a contract brick' })
    for (const bs of scanText([m.title, m.summary, ...m.playbook].join('\n\n'), `mission:${m.id}`)) {
      findings.push({ code: `BS_${bs.rule.toUpperCase()}`, where: `mission:${m.id}`, msg: `${bs.rule}: "${bs.match}"` })
    }
    for (const leak of scanForLeaks(JSON.stringify(m))) findings
      .push({ code: 'LEAK', where: `mission:${m.id}`, msg: `${leak.kind}/${leak.rule} ${leak.sample}` })
    if (m.bricks.length > 0 && m.bricks.every((bid) => catalog.brickById.has(bid))) {
      const comp = checkBudget(catalog, m.id)
      if (comp.truncated) findings.push({ code: 'MISSION_OVER_BUDGET', where: `mission:${m.id}`, msg: `composed prompt exceeded ${comp.maxChars} chars` })
    }
  }
  return { ok: findings.length === 0, bricks: catalog.bricks.length, missions: catalog.missions.length, domains: catalog.domains.length, findings }
}
