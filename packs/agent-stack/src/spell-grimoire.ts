// SISO role grimoires: grimoires/<name>.json bundles of <= 7 spells so a role never loads more than 7 active peers
// (skill shadowing costs about 21% accuracy past that). The catalog may hold any number of spells; a project compiles one grimoire.
//   siso.grimoire/1   { schema, id, title, spells: [<spell id>, ...1..7] }
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { KEBAB_RE, MAX_ACTIVE, isObj, listSpellIds, verifySpells, type Finding, type Spellbook, type VerifyReport } from './spell-verify.ts'
import { isStringArray, parseJson, stringOr } from './parse-json.ts'

const GRIMOIRE_SCHEMA = 'siso.grimoire/1'
export type Grimoire = { schema: string; id: string; title: string; spells: string[] }

const hasGrimoires = (root: string) => existsSync(join(root, 'grimoires'))

/** Every grimoires/*.json, each checked on its own: schema, id equals file name, 1..7 unique spells that exist. */
export function loadGrimoires(root: string): { grimoires: Grimoire[]; findings: Finding[] } {
  const grimoires: Grimoire[] = [], findings: Finding[] = []
  const dir = join(root, 'grimoires')
  if (!existsSync(dir)) return { grimoires, findings }
  const ids = listSpellIds(root)
  for (const file of readdirSync(dir).filter((n) => n.endsWith('.json')).toSorted()) {
    const name = file.slice(0, -'.json'.length)
    const bad = (msg: string) => findings.push({ spell: `grimoire:${name}`, code: 'grimoire', msg })
    let raw: unknown
    try { raw = parseJson(readFileSync(join(dir, file), 'utf8')) } catch (e) { bad(`${file} is not valid JSON: ${(e as Error).message}`); continue }
    if (!isObj(raw)) { bad(`${file} must be a JSON object`); continue }
    if (raw['schema'] !== GRIMOIRE_SCHEMA) bad(`schema must be "${GRIMOIRE_SCHEMA}"`)
    if (typeof raw['id'] !== 'string' || !KEBAB_RE.test(raw['id'])) bad('id must be kebab-case')
    else if (raw['id'] !== name) bad(`id "${raw['id']}" must equal its file name "${name}"`)
    if (typeof raw['title'] !== 'string' || raw['title'].length < 3) bad('title required')
    for (const k of Object.keys(raw)) if (!['schema', 'id', 'title', 'spells'].includes(k)) bad(`unknown key "${k}"`)
    const spells = raw['spells']
    if (!isStringArray(spells)) { bad('spells must be a string array'); continue }
    if (spells.length < 1 || spells.length > MAX_ACTIVE) bad(`${spells.length} spells; a grimoire holds 1..${MAX_ACTIVE} (anti-shadowing ceiling)`)
    if (new Set(spells).size !== spells.length) bad('spells lists a spell twice')
    for (const s of spells) if (!ids.includes(s)) bad(`lists "${s}" but spells/${s}/ does not exist`)
    grimoires.push({ schema: GRIMOIRE_SCHEMA, id: name, title: stringOr(raw['title'], name), spells })
  }
  return { grimoires, findings }
}

/** Findings for the whole catalog: each grimoire is valid and no spell in spells/ is left in zero grimoires. */
function grimoireFindings(root: string): { grimoires: Grimoire[]; findings: Finding[] } {
  const { grimoires, findings } = loadGrimoires(root)
  if (!hasGrimoires(root)) return { grimoires, findings }
  if (!grimoires.length) findings.push({ spell: 'grimoires', code: 'grimoire', msg: 'grimoires/ holds no grimoire' })
  const used = new Set(grimoires.flatMap((g) => g.spells))
  for (const id of listSpellIds(root)) if (!used.has(id)) findings
    .push({ spell: id, code: 'orphan', msg: `spells/${id}/ belongs to no grimoire; add it to one or delete it` })
  return { grimoires, findings }
}

export type CatalogReport = VerifyReport & { grimoires: Grimoire[] }
/** verifySpells plus the grimoire catalog: the full gate for a source root. */
export function verifyCatalog(root: string, today?: string): CatalogReport {
  const rep = verifySpells(root, today)
  const g = grimoireFindings(root)
  const findings = [...rep.findings, ...g.findings]
  return { ...rep, findings, grimoires: g.grimoires, ok: findings.length === 0 }
}

/** A grimoire as the book a compile uses. */
export const asBook = (g: Grimoire): Spellbook => ({ schema: 'siso.spellbook/1', id: g.id, title: g.title, maxActive: MAX_ACTIVE, spells: g.spells })
