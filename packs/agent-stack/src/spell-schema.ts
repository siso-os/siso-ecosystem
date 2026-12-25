// SISO Spells 2.0 schema: the fixed names, limits and paths every spell tool agrees on.
import { basename, resolve } from 'node:path'

export const SPELL_SCHEMA = 'siso.spell/1'
export const SPELLBOOK_SCHEMA = 'siso.spellbook/1'
export const LOCK_SCHEMA = 'siso.grimoire.lock/1'
export const SCHOOLS = ['cantrip', 'divination', 'evocation', 'abjuration', 'transmutation', 'conjuration', 'meta-magic'] as const
export const TIERS = ['T0-cantrip', 'T1-ritual', 'T2-high', 'T3-mythic'] as const
/** Bedrock (siso-ecosystem) read-only aliases so spells validate unchanged across both repos. */
export const TIER_ALIASES = ['T1-incantation', 'T2-runic'] as const
export const GQ_ID_RE = /^(?:M|P)?GQ-[A-Z0-9-]+$/
export const OBSERVATION_KINDS = ['scar', 'shortcut', 'reagent', 'compression', 'cross-realm'] as const
export const MAX_SPELL_LINES = 120
export const MAX_ACTIVE = 7
export const MAX_REVIEW_DAYS = 90
/** Unlicensed or copyleft external repos that must never be stamped as permissive upstream lineage (META-B C2). */
export const FORBIDDEN_UPSTREAM_RE =
  /(?:cursor\/plugins|anthropics\/skills|vercel-labs\/agent-skills|vercel-labs\/just-bash|karpathy\/autoresearch|trailofbits\/skills)(?:$|[/?#])/i
export const KEBAB_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const LOCK_REL = '.siso/grimoire.lock.json'
/** Per-source lock path so two repos compiled into one target never clobber each other's links. */
export function lockRelFor(source: string, o: { lockName?: string | undefined; legacy?: boolean | undefined } = {}): string {
  if (o.legacy) return LOCK_REL
  const slug = (o.lockName ?? basename(resolve(source))).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'source'
  return `.siso/grimoire-${slug}.lock.json`
}
export const OBSERVATION_LOG_REL = '.siso/spell-observations.jsonl'
/** Runtime skill folders a spell can be projected into. */
export const TARGET_DIRS = { claude: '.claude/skills', codex: '.agents/skills', codexHome: '.codex/skills', gemini: '.gemini/config/skills' } as const
export type TargetName = keyof typeof TARGET_DIRS
/** Compiled by default; codexHome and gemini are opt-in via --targets. */
export const DEFAULT_TARGETS: TargetName[] = ['claude', 'codex']
