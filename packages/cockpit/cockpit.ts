// Cockpit compiler: a client-owned roles.json in, four enforcement files out. Pure and deterministic: no clock, no
// network, no environment, no file access. The same roles always render byte-identical output, so a client can vendor
// this file, edit roles.json and re-render without anyone from the agency (src/exit-drill.ts proves it).
//
//   t3-policy.json               machine policy for T3 (ceiling by tier, drivers, Connect toggle)
//   claude-managed-settings.json auto-updating private marketplace from the client's own <org>/agent-stack only
//   bifrost-virtual-keys.json    per-seat integer-cent caps; names an env var per seat, never a key
//   upstream.lock                generator version plus SHA-256 of every rendered file; brand-neutral
import { createHash } from 'node:crypto'
import { parseJson } from '../contract/contract.api.ts'

export const CYTO_VERSION = '1.3.0'
export const ROLES_SCHEMA_ID = 'siso.cockpit-roles/1'
export const RENDERED_NAMES = ['bifrost-virtual-keys.json', 'claude-managed-settings.json', 't3-policy.json', 'upstream.lock'] as const

export type Tier = 'O' | 'S' | 'R'
export type Driver = 'claude' | 'codex' | 'antigravity'
export type T3Driver = 'claudeAgent' | 'codex' | 'antigravity'
export type RuntimeMode = 'auto-accept-edits' | 'approval-required'
export type Seat = {
  seatId: string
  tier: Tier
  dailyCapCents: number
  monthlyCapCents: number
  allowedDrivers: Driver[]
  skillPacks: string[]
  connectAllowed: boolean
}
export type Roles = { schema: string; orgDisplayName: string; orgRepo: string; defaultTier: Tier; seats: Seat[] }
export type RenderedFiles = Record<string, string>
export type Validation = { ok: true; roles: Roles } | { ok: false; errors: string[] }

export const TIERS: readonly Tier[] = ['O', 'S', 'R']
export const DRIVERS: readonly Driver[] = ['claude', 'codex', 'antigravity']
// Stock T3 has no read-only runtimeMode; Tier R pairs approval-required in T3 with read-only permissions in Claude settings.
export const TIER_MODE: Readonly<Record<Tier, RuntimeMode>> = { O: 'auto-accept-edits', S: 'approval-required', R: 'approval-required' }
export const T3_DRIVER_MAP: Readonly<Record<Driver, T3Driver>> = { claude: 'claudeAgent', codex: 'codex', antigravity: 'antigravity' }

// These three mirror cockpit/roles.schema.json; test/cockpit.test.ts fails if they drift.
export const SEAT_ID = /^seat-(?=[a-z0-9-]*[0-9])[a-z0-9-]+$/
export const ORG_REPO = /^[a-z0-9][a-z0-9-]*\/agent-stack$/
export const SKILL_PACK = /^[a-z0-9][a-z0-9._-]{0,63}$/
const DISPLAY_NAME = /^[^\s<>@/\\][^<>@/\\]*$/
const AGENCY_BRAND = /siso/i
const MONEY_FLOAT = /"(?:daily|monthly)CapCents"\s*:\s*-?\d+(?:\.\d+|[eE])/
const SEAT_KEYS = ['seatId', 'tier', 'dailyCapCents', 'monthlyCapCents', 'allowedDrivers', 'skillPacks', 'connectAllowed']
const ROLES_KEYS = ['schema', 'orgDisplayName', 'orgRepo', 'defaultTier', 'seats']

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isTier = (v: unknown): v is Tier => TIERS.some((t) => t === v)
const isDriver = (v: unknown): v is Driver => DRIVERS.some((d) => d === v)
const cents = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const extra = (o: Obj, keys: string[], at: string): string[] => Object.keys(o).filter((k) => !keys.includes(k)).map((k) => `${at}.${k}: unknown property`)
const missing = (o: Obj, keys: string[], at: string): string[] => keys.filter((k) => !(k in o)).map((k) => `${at}.${k}: required`)

function checkSeat(v: unknown, i: number): { seat?: Seat; errors: string[] } {
  const at = `seats[${i}]`
  if (!isObj(v)) return { errors: [`${at}: must be an object`] }
  const errors = [...extra(v, SEAT_KEYS, at), ...missing(v, SEAT_KEYS, at)]
  const { seatId, tier, dailyCapCents: day, monthlyCapCents: month, allowedDrivers, skillPacks, connectAllowed } = v
  if (isStr(seatId) && !SEAT_ID.test(seatId)) {
    errors.push(`${at}.seatId: must be an opaque id like "seat-a1" (seat- + lowercase/digits/dashes, >=1 digit); names and emails are refused`)
  }
  else if (isStr(seatId) && AGENCY_BRAND.test(seatId)) errors.push(`${at}.seatId: must not carry an agency brand`)
  else if ('seatId' in v && !isStr(seatId)) errors.push(`${at}.seatId: must be a string`)
  if ('tier' in v && !isTier(tier)) errors.push(`${at}.tier: must be one of ${TIERS.join(', ')}`)
  if ('dailyCapCents' in v && !cents(day)) errors.push(`${at}.dailyCapCents: must be a non-negative safe integer (whole cents, no floats)`)
  if ('monthlyCapCents' in v && !cents(month)) errors.push(`${at}.monthlyCapCents: must be a non-negative safe integer (whole cents, no floats)`)
  else if (cents(day) && cents(month) && month < day) errors.push(`${at}.monthlyCapCents: ${month} is below dailyCapCents ${day}`)
  if ('allowedDrivers' in v) {
    const validDrivers = Array.isArray(allowedDrivers) && allowedDrivers.length > 0 && allowedDrivers.every(isDriver)
    if (!validDrivers || new Set(allowedDrivers).size !== allowedDrivers.length) {
      errors.push(`${at}.allowedDrivers: a non-empty list of unique drivers from ${DRIVERS.join(', ')}`)
    }
  }
  if ('skillPacks' in v) {
    const validPacks = Array.isArray(skillPacks) && skillPacks.every((p) => isStr(p) && SKILL_PACK.test(p) && !AGENCY_BRAND.test(p))
    if (!validPacks || new Set(skillPacks).size !== skillPacks.length) {
      errors.push(`${at}.skillPacks: unique pack names (lowercase letters, digits, . _ -), none carrying an agency brand`)
    }
  }
  if ('connectAllowed' in v && typeof connectAllowed !== 'boolean') errors.push(`${at}.connectAllowed: must be a boolean`)
  if (
    errors.length > 0 || !isStr(seatId) || !isTier(tier) || !cents(day) || !cents(month)
    || !Array.isArray(allowedDrivers) || !Array.isArray(skillPacks) || typeof connectAllowed !== 'boolean'
  ) return { errors }
  return {
    errors,
    seat: {
      seatId, tier, dailyCapCents: day, monthlyCapCents: month, connectAllowed,
      allowedDrivers: allowedDrivers.filter(isDriver), skillPacks: skillPacks.filter(isStr),
    },
  }
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) < 32) return true
  return false
}

/** Every reason roles.json is refused, never a half-accepted manifest. */
export function validateRoles(input: unknown): Validation {
  if (!isObj(input)) return { ok: false, errors: ['roles: must be a JSON object'] }
  const errors = [...extra(input, ROLES_KEYS, 'roles'), ...missing(input, ROLES_KEYS, 'roles')]
  const { schema, orgDisplayName, orgRepo, defaultTier, seats } = input
  if ('schema' in input && schema !== ROLES_SCHEMA_ID) errors.push(`schema: must be "${ROLES_SCHEMA_ID}"`)
  if ('orgDisplayName' in input) {
    if (!isStr(orgDisplayName) || orgDisplayName.length > 80 || !DISPLAY_NAME.test(orgDisplayName) || hasControlChar(orgDisplayName)) {
      errors.push('orgDisplayName: 1-80 characters, no markup, no "@", no slashes')
    } else if (AGENCY_BRAND.test(orgDisplayName)) errors.push('orgDisplayName: must be white-label (no agency brand)')
  }
  if ('orgRepo' in input) {
    if (!isStr(orgRepo) || !ORG_REPO.test(orgRepo)) errors.push('orgRepo: must be "<client-org>/agent-stack" in lowercase')
    else if (AGENCY_BRAND.test(orgRepo)) errors.push('orgRepo: must be the client\'s own org, never the agency\'s')
  }
  if ('defaultTier' in input && !isTier(defaultTier)) errors.push(`defaultTier: must be one of ${TIERS.join(', ')}`)
  const good: Seat[] = []
  if ('seats' in input) {
    if (!Array.isArray(seats) || seats.length === 0 || seats.length > 200) errors.push('seats: a list of 1 to 200 seats')
    else {
      for (const [i, s] of seats.entries()) {
        const r = checkSeat(s, i)
        errors.push(...r.errors)
        if (r.seat) good.push(r.seat)
      }
      const seenIds = new Set<string>()
      for (const s of good) {
        if (seenIds.has(s.seatId)) errors.push(`seats: duplicate seatId "${s.seatId}"`)
        else seenIds.add(s.seatId)
      }
    }
  }
  if (errors.length > 0 || !isStr(orgDisplayName) || !isStr(orgRepo) || !isTier(defaultTier)) return { ok: false, errors }
  return { ok: true, roles: { schema: ROLES_SCHEMA_ID, orgDisplayName, orgRepo, defaultTier, seats: good } }
}

/** Parse roles.json text. A float written as a money cap (12.5) is refused here, where the literal is still visible. */
export function parseRoles(text: string): Validation {
  let data: unknown
  try { data = parseJson(text) } catch { return { ok: false, errors: ['roles: not valid JSON'] } }
  const v = validateRoles(data)
  if (MONEY_FLOAT.test(text)) {
    return { ok: false, errors: [...(v.ok ? [] : v.errors), 'money: a cap is written as a decimal or exponent literal; use whole integer cents'] }
  }
  return v
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')
const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`
const sortedUnique = <T extends string>(xs: T[]): T[] => [...new Set(xs)].toSorted()
const bySeat = (a: Seat, b: Seat): number => (a.seatId < b.seatId ? -1 : a.seatId > b.seatId ? 1 : 0)

/** Canonical form: seats ordered by id, lists sorted, so field order in roles.json never changes the output. */
export function canonicalRoles(r: Roles): Roles {
  const seats = r.seats
    .map((s) => ({ ...s, allowedDrivers: sortedUnique(s.allowedDrivers), skillPacks: sortedUnique(s.skillPacks) }))
    .toSorted(bySeat)
  return { schema: r.schema, orgDisplayName: r.orgDisplayName, orgRepo: r.orgRepo, defaultTier: r.defaultTier, seats }
}
export const rolesDigest = (r: Roles): string => sha256(json(canonicalRoles(r)))

function policyFor(seats: Seat[]): { maxRuntimeMode: RuntimeMode; allowedDrivers: T3Driver[]; connect: boolean } | undefined {
  const first = seats[0]
  if (!first) return undefined
  const drivers = sortedUnique(seats.flatMap((s) => s.allowedDrivers)).map((d) => T3_DRIVER_MAP[d])
  return { maxRuntimeMode: TIER_MODE[first.tier], allowedDrivers: sortedUnique(drivers), connect: seats.every((s) => s.connectAllowed) }
}

function renderPolicy(r: Roles): string {
  // Real stock T3 ManagedPolicyDocument schema (verified by `t3 policy check`, fail-closed on unknown keys).
  const dflt = policyFor(r.seats.filter((s) => s.tier === r.defaultTier))
  return json({
    schemaVersion: 1,
    organization: r.orgDisplayName,
    supportUrl: `https://github.com/${r.orgRepo}/issues`,
    limits: {
      maxRuntimeMode: TIER_MODE[r.defaultTier],
      connect: dflt?.connect ?? false,
      providers: {
        allowedDrivers: dflt?.allowedDrivers ?? [],
      },
    },
  })
}

function renderClaude(r: Roles): string {
  const org = r.orgRepo.split('/')[0] ?? ''
  const market = `${org}-agent-stack`
  const enabledPlugins: Record<string, boolean> = {}
  for (const p of sortedUnique(r.seats.flatMap((s) => s.skillPacks))) enabledPlugins[`${p}@${market}`] = true
  return json({
    extraKnownMarketplaces: { [market]: { source: { source: 'github', repo: r.orgRepo }, autoUpdate: true } },
    strictKnownMarketplaces: [{ source: 'github', repo: r.orgRepo }],
    enabledPlugins,
    allowManagedHooksOnly: true,
    allowManagedPermissionRulesOnly: true,
  })
}

function renderBifrost(r: Roles): string {
  const envName = (id: string) => `BIFROST_VK_${id.toUpperCase().replace(/-/g, '_')}`
  return json({
    virtualKeys: r.seats.map((s) => ({
      id: `vk-${s.seatId}`,
      seatId: s.seatId,
      dailyCapCents: s.dailyCapCents,
      monthlyCapCents: s.monthlyCapCents,
      allowedDrivers: s.allowedDrivers,
      credentialEnv: envName(s.seatId),
    })),
  })
}

/** Roles in, the four files out. Throws on invalid roles: nothing is ever rendered from a half-valid manifest. */
export function renderCockpit(input: Roles, opts: { cytoVersion?: string } = {}): RenderedFiles {
  const check = validateRoles(input)
  if (!check.ok) throw new Error(`invalid roles:\n- ${check.errors.join('\n- ')}`)
  const r = canonicalRoles(check.roles)
  const files: RenderedFiles = {
    'bifrost-virtual-keys.json': renderBifrost(r),
    'claude-managed-settings.json': renderClaude(r),
    't3-policy.json': renderPolicy(r),
  }
  const lock = {
    lockVersion: 1,
    generator: 'cyto-cockpit',
    generatorVersion: opts.cytoVersion ?? CYTO_VERSION,
    rolesSchema: 'cockpit-roles/1',
    agencyRuntimeDeps: 0,
    rolesSha256: rolesDigest(r),
    files: Object.fromEntries(Object.entries(files).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([n, c]) => [n, sha256(c)])),
  }
  return { ...files, 'upstream.lock': json(lock) }
}
