// Shared helpers for the spells tests.
import { cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { sha256, verifySpell } from '../src/spells.ts'
import { mkTmp } from './helpers.ts'
import { parseJson } from '../src/parse-json.ts'

export const TODAY = '2026-12-14' // fixed clock: the shipped spells carry reviewBy 2027-03-14, exactly 90 days out
export const FLAGSHIP = ['siso-poteto-mode', 'spell-evolve', 'superintelligence'] // the default spellbook.json
export const ALL_SPELLS = readdirSync(join(ROOT, 'spells')).filter((n) => !n.endsWith('.json')).toSorted()
export const GRIMOIRES = ['adversarial-and-audit', 'bench-and-harness', 'core', 'fleet-and-strategy', 'gold-mining', 'infra-compute', 'live-core',
  'push-buttons', 'ui-and-delivery', 'verification-and-craft']
type Fields = Record<string, unknown>
/** The manifest, grimoire and lock fields the tests read or mutate; everything else stays opaque. */
export type SpellJson = Fields & {
  reviewBy: string; title: string; spellSha256: string; extra?: unknown; spells: string[]
  invocation: Fields & { maxActivePeers: number }; mana: Fields & { maxTokens: number; promptMaxTokens: number }
  counterspell: Fields & { machineGate: string; falsifierCmd: string }; evolution: Fields & { recursionDepthLimit: number }
  ablation: Fields; lineage: Fields; reagents: Fields
  godQuestionIds?: unknown; entrypoint?: unknown
}
/** Read a shipped or test-planted JSON file as the shape the caller names. */
export const readJson = <T = SpellJson>(p: string): T => parseJson(readFileSync(p, 'utf8')) as T

/** A private copy of spells/ and grimoires/ that a test may break freely. */
export function copySpells(): string {
  const dir = mkTmp('siso-spells-')
  cpSync(join(ROOT, 'spells'), join(dir, 'spells'), { recursive: true })
  cpSync(join(ROOT, 'grimoires'), join(dir, 'grimoires'), { recursive: true })
  return dir
}
/** Edit one spell and optionally reseal it, so only the planted fault can fail. */
export function edit(root: string, id: string, fn: (text: string, m: SpellJson) => { text?: string; m?: SpellJson }, reseal = true) {
  const mp = join(root, 'spells', id, 'spell.json'), tp = join(root, 'spells', id, 'SPELL.md')
  const r = fn(readFileSync(tp, 'utf8'), readJson(mp))
  const text = r.text ?? readFileSync(tp, 'utf8'), m = r.m ?? readJson<SpellJson>(mp)
  writeFileSync(tp, text)
  if (reseal) m.spellSha256 = sha256(text)
  writeFileSync(mp, JSON.stringify(m, null, 2))
}
export const codes = (root: string, id: string) => verifySpell(root, id, TODAY).findings.map((f) => f.code)
export const quiet = <T>(fn: () => T): T => {
  const out = process.stdout.write.bind(process.stdout), err = process.stderr.write.bind(process.stderr)
  process.stdout.write = () => true; process.stderr.write = () => true
  try { return fn() } finally { process.stdout.write = out; process.stderr.write = err }
}
