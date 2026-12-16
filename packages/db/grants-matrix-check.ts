// grants-matrix-check: plain-code roles x capabilities verifier (BENCH-3: 0.45 ms on 14 x 106; Z3 needed 160-217 ms).
// Input is the declarative matrix (rows of app.role_capabilities, with role inheritance) plus invariant rules.
// It computes each role's effective capabilities (transitive closure over `inherits`, cycle-safe) and reports every
// violation with the role, the capability and the path that granted it. It also diffs against a baseline matrix, so a
// capability added to a role that nobody declared shows as drift. Tiers are the matrix's own ordered list (lowest first;
// default viewer < operator < admin), so a product names its own. Pure and synchronous; no solver, no I/O.
// pgRoleFindings is the one live check: the same matrix against a real cluster's pg_roles and pg_auth_members.
import type { Conn } from './pg-rollback-harness.ts'

export type Tier = string
export const DEFAULT_TIERS: readonly Tier[] = ['viewer', 'operator', 'admin']
export interface RoleDef { tier: Tier; grants: string[]; inherits?: string[] }
export interface Matrix { capabilities: string[]; roles: Record<string, RoleDef>; /** Lowest first; default DEFAULT_TIERS. */ tiers?: readonly Tier[] }

/** `*` matches any run of characters, so `staff.*` covers `staff.roster.read`. */
export type Rule =
  | { kind: 'never'; role: string; capability: string; why: string }
  | { kind: 'onlyRoles'; capability: string; roles: string[]; why: string }
  | { kind: 'tierFloor'; capability: string; min: Tier; why: string }
  | { kind: 'exclusive'; a: string; b: string; why: string }

export interface Finding { rule: Rule['kind'] | 'drift' | 'unknown-capability' | 'inherit-cycle' | 'unknown-role' | 'unknown-tier' | 'missing-pg-role' | 'pg-inherit-drift'; role: string; capability: string; message: string }

const compiled = new Map<string, RegExp>()
const re = (glob: string): RegExp => {
  let r = compiled.get(glob)
  if (!r) compiled.set(glob, (r = new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)))
  return r
}
const matches = (glob: string, s: string): boolean => re(glob).test(s)

/** Effective capabilities per role, and for each one the role it was first granted in (for the path in messages). */
export function closure(m: Matrix): { effective: Map<string, Map<string, string>>; findings: Finding[] } {
  const findings: Finding[] = []
  const effective = new Map<string, Map<string, string>>()
  const visit = (name: string, trail: string[]): Map<string, string> => {
    const done = effective.get(name)
    if (done) return done
    const def = m.roles[name]
    const out = new Map<string, string>()
    if (!def) return out
    if (trail.includes(name)) {
      findings.push({ rule: 'inherit-cycle', role: name, capability: '', message: `role inheritance cycle: ${[...trail, name].join(' -> ')}` })
      return out
    }
    for (const g of def.grants) out.set(g, name)
    for (const parent of def.inherits ?? []) {
      if (!m.roles[parent]) { findings.push({ rule: 'unknown-role', role: name, capability: '', message: `${name} inherits unknown role ${parent}` }); continue }
      for (const [cap, via] of visit(parent, [...trail, name])) if (!out.has(cap)) out.set(cap, `${via} (inherited by ${name})`)
    }
    effective.set(name, out)
    return out
  }
  for (const name of Object.keys(m.roles)) visit(name, [])
  return { effective, findings }
}

export function checkMatrix(m: Matrix, rules: readonly Rule[], baseline?: Matrix): Finding[] {
  const { effective, findings } = closure(m)
  const tiers = m.tiers ?? DEFAULT_TIERS
  const rank = (t: Tier): number => tiers.indexOf(t)
  for (const [role, def] of Object.entries(m.roles)) {
    if (rank(def.tier) < 0) findings.push({ rule: 'unknown-tier', role, capability: '', message: `${role} is mapped to tier "${def.tier}", which is not one of ${tiers.join(' < ')}` })
  }
  for (const rule of rules) {
    if (rule.kind === 'tierFloor' && rank(rule.min) < 0) findings.push({ rule: 'unknown-tier', role: '', capability: rule.capability, message: `a tierFloor rule names tier "${rule.min}", which is not one of ${tiers.join(' < ')}` })
  }
  const known = new Set(m.capabilities)
  for (const [role, caps] of effective) {
    for (const [cap, via] of caps) {
      if (!known.has(cap)) findings.push({ rule: 'unknown-capability', role, capability: cap, message: `${role} holds "${cap}", which is not in the capability catalog (via ${via})` })
    }
  }
  for (const rule of rules) {
    for (const [role, caps] of effective) {
      const def = m.roles[role]
      if (!def) continue
      if (rule.kind === 'never' && matches(rule.role, role)) {
        for (const [cap, via] of caps) if (matches(rule.capability, cap)) findings.push({ rule: rule.kind, role, capability: cap, message: `ESCALATION ${role} must never hold ${cap} (${rule.why}); granted via ${via}` })
      } else if (rule.kind === 'onlyRoles' && !rule.roles.includes(role)) {
        for (const [cap, via] of caps) if (matches(rule.capability, cap)) findings.push({ rule: rule.kind, role, capability: cap, message: `ESCALATION ${cap} is reserved for ${rule.roles.join('/')}, but ${role} holds it (${rule.why}); granted via ${via}` })
      } else if (rule.kind === 'tierFloor' && rank(def.tier) >= 0 && rank(rule.min) >= 0 && rank(def.tier) < rank(rule.min)) {
        for (const [cap, via] of caps) if (matches(rule.capability, cap)) findings.push({ rule: rule.kind, role, capability: cap, message: `ESCALATION ${role} is mapped to tier "${def.tier}" but holds ${cap}, which needs tier >= ${rule.min} (${rule.why}); granted via ${via}` })
      } else if (rule.kind === 'exclusive') {
        const a = [...caps.keys()].find((c) => matches(rule.a, c))
        const b = [...caps.keys()].find((c) => matches(rule.b, c))
        if (a && b) findings.push({ rule: rule.kind, role, capability: `${a} + ${b}`, message: `SEPARATION ${role} holds both ${a} and ${b} (${rule.why})` })
      }
    }
  }
  if (baseline) {
    const before = closure(baseline).effective
    for (const [role, caps] of effective) {
      const was = before.get(role)
      for (const [cap, via] of caps) if (!was?.has(cap)) findings.push({ rule: 'drift', role, capability: cap, message: `DRIFT ${role} gained ${cap} since the baseline${was ? '' : ' (role is new)'}; granted via ${via}` })
    }
  }
  return findings
}

/** Capabilities a role lost since the baseline: informational, never a failure. */
export function revoked(m: Matrix, baseline: Matrix): Array<{ role: string; capability: string }> {
  const now = closure(m).effective
  const out: Array<{ role: string; capability: string }> = []
  for (const [role, caps] of closure(baseline).effective) for (const cap of caps.keys()) if (!now.get(role)?.has(cap)) out.push({ role, capability: cap })
  return out
}

/** Example invariants for a staffing product: three access walls, plus the separation-of-duties pair every payout system needs. */
export const EXAMPLE_RULES: readonly Rule[] = [
  { kind: 'never', role: 'Chatter', capability: 'creators.pii.full', why: 'chatters see handles, never legal identity' },
  { kind: 'never', role: 'Creator', capability: 'staff.*', why: 'a creator never reads staff data' },
  { kind: 'never', role: 'Creator', capability: 'admin.*', why: 'a creator never administers' },
  { kind: 'tierFloor', capability: 'oracle.operate', min: 'operator', why: 'operating the oracle is never a viewer power' },
  { kind: 'onlyRoles', capability: 'creators.pii.full', roles: ['Owner', 'Admin', 'Compliance'], why: 'legal identity stays with the few' },
  { kind: 'exclusive', a: 'payouts.create', b: 'payouts.approve', why: 'the person who creates a payout cannot approve it' },
]

/** The PG role name of a matrix role: lower case, every run of other characters one underscore. */
export const pgRoleName = (role: string): string => role.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')

/**
 * The live check: every matrix role exists in the cluster's pg_roles, and its direct memberships (pg_auth_members) are
 * exactly its `inherits`. Read-only: one constant SELECT over every non-system role (no value is ever spliced into the
 * SQL); the matrix roles are picked out in code. `name` maps a matrix role to its PG role (default pgRoleName).
 */
export async function pgRoleFindings(conn: Conn, m: Matrix, name: (role: string) => string = pgRoleName): Promise<Finding[]> {
  const roles = Object.keys(m.roles)
  if (roles.length === 0) return []
  const out = await conn.exec("SELECT r.rolname || '|' || coalesce(string_agg(p.rolname, ',' ORDER BY p.rolname), '') FROM pg_roles r LEFT JOIN pg_auth_members am ON am.member = r.oid LEFT JOIN pg_roles p ON p.oid = am.roleid WHERE r.rolname !~ '^pg_' GROUP BY r.rolname")
  const live = new Map<string, string[]>()
  for (const line of out.split('\n').filter(Boolean)) {
    const [role = '', parents = ''] = line.split('|')
    live.set(role, parents.split(',').filter(Boolean))
  }
  const findings: Finding[] = []
  for (const role of roles) {
    const pg = name(role)
    const have = live.get(pg)
    if (!have) { findings.push({ rule: 'missing-pg-role', role, capability: '', message: `${role} has no PG role ${pg} in pg_roles` }); continue }
    const want = (m.roles[role]?.inherits ?? []).map(name).toSorted()
    if (JSON.stringify(want) !== JSON.stringify(have.toSorted())) findings.push({ rule: 'pg-inherit-drift', role, capability: '', message: `${pg} is a member of [${have.join(', ')}] in pg_auth_members; the matrix says [${want.join(', ')}]` })
  }
  return findings
}
