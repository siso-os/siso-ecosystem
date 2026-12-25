// Familiar v1 policy types, vendor-family folding, path normalization, oracle monotonicity globs, and defaults.
import { posix } from 'node:path'

export const FAMILIAR_POLICY_SCHEMA = 'siso.familiar.policy/1'
export const HARD_TITHE_CEILING_PCT = 10
export const MAX_WIP_PRS = 5
export const MIN_RESERVE_PCT = 5

/** Vendor aliases folded to one family so "claude" never judges "anthropic" and "antigravity" never judges "gemini". */
const VENDOR_FAMILY: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', claude: 'anthropic', claudeagent: 'anthropic', opus: 'anthropic', sonnet: 'anthropic', haiku: 'anthropic', fable: 'anthropic',
  openai: 'openai', gpt: 'openai', codex: 'openai', chatgpt: 'openai', o1: 'openai', o3: 'openai', o4: 'openai', astra: 'openai',
  google: 'google', gemini: 'google', deepmind: 'google', antigravity: 'google', agy: 'google',
  meta: 'meta', llama: 'meta', mistral: 'mistral', xai: 'xai', grok: 'xai',
  deepseek: 'deepseek', alibaba: 'alibaba', qwen: 'alibaba', moonshot: 'moonshot', kimi: 'moonshot', zhipu: 'zhipu', glm: 'zhipu',
}

export type LaneConfig = {
  instanceId: string
  model: string
  vendor: string
  maxPercent: number
  reservePercent: number
}

export type JudgeLaneConfig = { instanceId: string; model: string; vendor: string }

export type TitheConfig = {
  enabled: boolean
  mode: 'subtractive-only' | 'gated'
  maxSharePct: number
  hardCeilingPct: number
  maxSelfPrsPerWeek: number
  minEchoes: number
  cooldownHours: number
}

export type HeadroomConfig = {
  maxRepoBytes: number
  maxFileBytes: number
  bootMaxBytes: number
  skillMaxLines: number
  warnPct: number
  failPct: number
}

export type FamiliarPolicy = {
  schema: typeof FAMILIAR_POLICY_SCHEMA
  baseBranch: string
  maxOpenPrs: number
  maxDiffFiles: number
  maxDiffLoc: number
  minEmv: number
  requireApproval: boolean
  allowNewTests?: boolean
  lanes: { author: LaneConfig; judge: JudgeLaneConfig }
  tithe: TitheConfig
  headroom: HeadroomConfig
  frozenPaths: string[]
  verifyCmds: string[]
}

/** Hard-frozen guard/policy/workflow/eval paths: neither edited NOR added to by autonomous workers. */
const HARD_FROZEN_PATTERNS: readonly string[] = [
  '.familiar/**', '.siso/**', '.agents/hooks/**', '.github/workflows/**',
  'CODEOWNERS', '.github/CODEOWNERS', 'SCARS.json', 'shape-budget.json', 'agent-kit.lock', 'package.json',
  '**/evals/**', '**/guard/**', '**/*guard*', '**/*tithe*', '**/familiar*.ts', '**/prove-anti-forge*', '**/enforcement-locks*',
]

/** Append-only test paths: existing test files are SHA-256 immutable, but NEW regression tests with assertions are allowed. */
const APPEND_ONLY_TEST_PATTERNS: readonly string[] = [
  '**/test/**', '**/tests/**', '**/*.test.*', '**/*.spec.*',
]

export const DEFAULT_FROZEN_PATTERNS: readonly string[] = [
  ...HARD_FROZEN_PATTERNS,
  ...APPEND_ONLY_TEST_PATTERNS,
]

const APPEND_ONLY_SET = new Set(APPEND_ONLY_TEST_PATTERNS)

/** Normalize vendor string into canonical provider family (scans all tokens so router prefixes fold cleanly). */
export function vendorFamily(vendor: string): string {
  const cleaned = vendor.trim().toLowerCase()
  if (!cleaned) return ''
  if (VENDOR_FAMILY[cleaned]) return VENDOR_FAMILY[cleaned]
  const tokens = cleaned.split(/[\s:/_.@-]+/).filter(Boolean)
  for (const tok of tokens) if (VENDOR_FAMILY[tok]) return VENDOR_FAMILY[tok]
  return tokens[0] ?? ''
}

/** Recognize a known vendor family from an identifier/model string; returns null if unrecognized. */
export function knownVendorFamily(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase()
  if (!cleaned) return null
  if (VENDOR_FAMILY[cleaned]) return VENDOR_FAMILY[cleaned]
  for (const tok of cleaned.split(/[\s:/_.@-]+/).filter(Boolean)) if (VENDOR_FAMILY[tok]) return VENDOR_FAMILY[tok]
  return null
}

/** Assert author and judge belong to strictly different vendor families. */
export function assertCrossVendor(
  authorVendor: string,
  judgeVendor: string,
): { ok: boolean; authorFamily: string; judgeFamily: string; error: string | null } {
  const authorFamily = vendorFamily(authorVendor)
  const judgeFamily = vendorFamily(judgeVendor)
  if (!authorFamily) return { ok: false, authorFamily, judgeFamily, error: 'author vendor is required' }
  if (!judgeFamily) return { ok: false, authorFamily, judgeFamily, error: 'judge vendor is required' }
  if (authorFamily === judgeFamily) {
    return {
      ok: false, authorFamily, judgeFamily,
      error: `SAME_VENDOR_JUDGE: author "${authorVendor}" (${authorFamily}) and judge "${judgeVendor}" (${judgeFamily}) share one vendor family`,
    }
  }
  return { ok: true, authorFamily, judgeFamily, error: null }
}

/** Normalize a repo-relative path to POSIX form (stripping trailing slashes); returns null on traversal or absolute path. */
export function normalizeRelPath(relPath: string): string | null {
  const raw = relPath.replace(/\\/g, '/').trim().replace(/\/+$/, '')
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return null
  const norm = posix.normalize(raw).replace(/^\.\//, '').replace(/\/+$/, '')
  if (norm === '' || norm === '.' || norm === '..' || norm.startsWith('../')) return null
  return norm
}

/** Convert a simple glob pattern (*, **, ?) into a strict case-insensitive anchored RegExp (APFS/NTFS safe). */
function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  let rx = '^'
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i] ?? ''
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') { rx += '(?:.*/)?'; i += 2 } else { rx += '.*'; i += 1 }
    } else if (ch === '*') rx += '[^/]*'
    else if (ch === '?') rx += '[^/]'
    else if (/[.+^${}()|[\]\\]/.test(ch)) rx += `\\${ch}`
    else rx += ch
  }
  return new RegExp(`${rx}$`, 'i')
}

/** True if relPath hits any hard-frozen guard/policy/workflow or custom non-test frozen pattern (fail-closed). */
function isHardFrozenPath(relPath: string, patterns: readonly string[] = []): boolean {
  const norm = normalizeRelPath(relPath)
  if (norm === null) return true
  const customHard = patterns.filter((p) => !APPEND_ONLY_SET.has(p))
  const all = [...HARD_FROZEN_PATTERNS, ...customHard]
  return all.some((pat) => globToRegExp(pat).test(norm))
}

/** True if relPath is an append-only test path and NOT hard-frozen. */
export function isAppendOnlyTestPath(relPath: string, patterns: readonly string[] = []): boolean {
  const norm = normalizeRelPath(relPath)
  if (norm === null || isHardFrozenPath(norm, patterns)) return false
  return APPEND_ONLY_TEST_PATTERNS.some((pat) => globToRegExp(pat).test(norm))
}

/** True if relPath hits any immutable oracle/guard/test path (treats traversal/invalid paths as frozen = fail-closed). */
export function isFrozenPath(relPath: string, patterns: readonly string[] = DEFAULT_FROZEN_PATTERNS): boolean {
  const norm = normalizeRelPath(relPath)
  if (norm === null) return true
  const all = [...DEFAULT_FROZEN_PATTERNS, ...patterns]
  return all.some((pat) => globToRegExp(pat).test(norm))
}

export function defaultFamiliarPolicy(overrides: Partial<FamiliarPolicy> = {}): FamiliarPolicy {
  return {
    schema: FAMILIAR_POLICY_SCHEMA,
    baseBranch: overrides.baseBranch ?? 'main',
    maxOpenPrs: overrides.maxOpenPrs ?? 3,
    maxDiffFiles: overrides.maxDiffFiles ?? 25,
    maxDiffLoc: overrides.maxDiffLoc ?? 1000,
    minEmv: overrides.minEmv ?? 0.15,
    requireApproval: overrides.requireApproval ?? true,
    allowNewTests: overrides.allowNewTests ?? true,
    lanes: overrides.lanes ?? {
      author: { instanceId: 'codex', model: 'gpt-6.3-astra', vendor: 'openai', maxPercent: 75, reservePercent: 5 },
      judge: { instanceId: 'claudeLord', model: 'claude-sonnet-5-5', vendor: 'anthropic' },
    },
    tithe: overrides.tithe ?? {
      enabled: true, mode: 'subtractive-only', maxSharePct: 5, hardCeilingPct: 10,
      maxSelfPrsPerWeek: 1, minEchoes: 3, cooldownHours: 24,
    },
    headroom: overrides.headroom ?? {
      maxRepoBytes: 26_214_400, maxFileBytes: 262_144, bootMaxBytes: 4096, skillMaxLines: 120, warnPct: 80, failPct: 95,
    },
    frozenPaths: overrides.frozenPaths ?? [...DEFAULT_FROZEN_PATTERNS],
    verifyCmds: overrides.verifyCmds ?? ['npm test'],
  }
}
