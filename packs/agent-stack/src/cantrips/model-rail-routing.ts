// Runtime enforcement for profiles/model-rail-routing.json (PR-09 Frontier-vs-Cheap-Rail routing).
// Forbids loading preferredModelClass "frontier" / "cross-family" prose spells onto cheap-rail (haiku) loops;
// routes cheap-rail strictly to $0 T0-cantrip spells. Zero external dependencies, $0, 0 tokens.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from '../brand.ts'
import { asRecord, isRecord, isStringArray, parseJson } from '../parse-json.ts'

const RAIL_ROUTING_SCHEMA = 'siso.model-rail-routing/1'
export type ModelRail = 'cheap-rail' | 'frontier' | 'cross-family'

export interface RailRule {
  readonly models?: readonly string[]
  readonly allowedTiers: readonly string[]
  readonly allowedPreferredModelClasses: readonly string[]
  readonly forbiddenPreferredModelClasses: readonly string[]
  readonly allowProseSpells: boolean
  readonly maxPromptTokens: number
  readonly requiresDistinctVendors?: boolean
}

export interface ModelRailRoutingPolicy {
  readonly schema: typeof RAIL_ROUTING_SCHEMA
  readonly rails: Readonly<Record<ModelRail, RailRule>>
  readonly forbiddenUpstreamRepos: readonly string[]
}

export interface SpellRoutingManifest {
  readonly id: string
  readonly tier: string
  readonly mana: {
    readonly preferredModelClass: string
    readonly maxTokens?: number
    readonly promptMaxTokens?: number
  }
}

export interface RailCheckResult {
  readonly allowed: boolean
  readonly rail: ModelRail
  readonly model: string
  readonly spellId: string
  readonly tier: string
  readonly preferredModelClass: string
  readonly reason: string
}

export const DEFAULT_POLICY_PATH = join(ROOT, 'profiles', 'model-rail-routing.json')

const isRailRule = (v: unknown): v is RailRule => isRecord(v) && isStringArray(v['allowedTiers']) && isStringArray(v['allowedPreferredModelClasses'])
  && isStringArray(v['forbiddenPreferredModelClasses']) && typeof v['allowProseSpells'] === 'boolean' && typeof v['maxPromptTokens'] === 'number'
const isRoutingPolicy = (v: unknown): v is ModelRailRoutingPolicy => isRecord(v) && isRecord(v['rails'])
  && isRailRule(v['rails']['cheap-rail']) && isRailRule(v['rails']['frontier']) && isStringArray(v['forbiddenUpstreamRepos'])

export const isSpellRoutingManifest = (v: unknown): v is SpellRoutingManifest => isRecord(v) && typeof v['id'] === 'string' && typeof v['tier'] === 'string'
  && isRecord(v['mana']) && typeof v['mana']['preferredModelClass'] === 'string'

/** Load and validate profiles/model-rail-routing.json. */
export function loadModelRailPolicy(policyPath: string = DEFAULT_POLICY_PATH): ModelRailRoutingPolicy {
  const raw = asRecord(parseJson(readFileSync(resolve(policyPath), 'utf8')))
  if (raw['schema'] !== RAIL_ROUTING_SCHEMA) throw new Error(`unexpected routing schema: ${String(raw['schema'])}`)
  const rails = asRecord(raw['rails'])
  if (!rails['cheap-rail'] || !rails['frontier']) throw new Error('routing policy missing cheap-rail or frontier rules')
  if (!isRoutingPolicy(raw)) throw new Error('routing policy rules are malformed')
  return raw
}

/** Classify a model name or rail token into its execution rail. Unknown models fail closed to cheap-rail. */
export function classifyModelRail(modelOrRail: string, policy: ModelRailRoutingPolicy = loadModelRailPolicy()): ModelRail {
  const norm = modelOrRail.trim().toLowerCase()
  if (norm === 'cross-family') return 'cross-family'
  if (norm === 'frontier') return 'frontier'
  if (norm === 'cheap-rail') return 'cheap-rail'
  for (const rail of ['cheap-rail', 'frontier'] as const) {
    const models = policy.rails[rail].models ?? []
    if (models.some((m) => m.toLowerCase() === norm)) return rail
  }
  if (/haiku|mini|flash[-_ ]?lite|nano|cheap/.test(norm)) return 'cheap-rail'
  if (/opus|neon|astra|sonnet|frontier/.test(norm)) return 'frontier'
  // Fail closed: unknown model defaults to cheap-rail restrictions so frontier prose never leaks silently.
  return 'cheap-rail'
}

/** Enforce the Frontier-vs-Cheap-Rail routing contract for a single spell manifest on a target model or rail. */
export function checkSpellRailCompatibility(
  manifest: SpellRoutingManifest,
  modelOrRail: string,
  policy: ModelRailRoutingPolicy = loadModelRailPolicy(),
): RailCheckResult {
  const rail = classifyModelRail(modelOrRail, policy)
  const rule = policy.rails[rail]
  const pref = manifest.mana.preferredModelClass
  const base = { rail, model: modelOrRail, spellId: manifest.id, tier: manifest.tier, preferredModelClass: pref }

  if (rule.forbiddenPreferredModelClasses.includes(pref)) {
    return {
      ...base,
      allowed: false,
      reason: `forbidden on ${rail}: spell "${manifest.id}" requires preferredModelClass="${pref}" (route ${rail} strictly to $0 T0-cantrip spells)`,
    }
  }
  if (!rule.allowedTiers.includes(manifest.tier)) {
    return {
      ...base,
      allowed: false,
      reason: `forbidden on ${rail}: spell "${manifest.id}" has tier="${manifest.tier}" (allowed: ${rule.allowedTiers.join(', ')})`,
    }
  }
  if (!rule.allowedPreferredModelClasses.includes(pref)) {
    return {
      ...base,
      allowed: false,
      reason: `forbidden on ${rail}: preferredModelClass="${pref}" not in allowlist (${rule.allowedPreferredModelClasses.join(', ')})`,
    }
  }
  return { ...base, allowed: true, reason: `allowed on ${rail}` }
}

/** Partition a batch of spell manifests into allowed vs blocked for a target model or rail. */
export function filterSpellsForModel(
  manifests: readonly SpellRoutingManifest[],
  modelOrRail: string,
  policy: ModelRailRoutingPolicy = loadModelRailPolicy(),
): { rail: ModelRail; allowed: RailCheckResult[]; blocked: RailCheckResult[] } {
  const rail = classifyModelRail(modelOrRail, policy)
  const allowed: RailCheckResult[] = []
  const blocked: RailCheckResult[] = []
  for (const m of manifests) {
    const r = checkSpellRailCompatibility(m, modelOrRail, policy)
    if (r.allowed) allowed.push(r)
    else blocked.push(r)
  }
  return { rail, allowed, blocked }
}
