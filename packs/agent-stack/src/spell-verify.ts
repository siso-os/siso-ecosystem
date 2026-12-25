// SISO Spells 2.0 core (schema, validators, spellbook): validate canonical spells/<id>/{SPELL.md,spell.json}. Pure Node, no deps.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from './skills.ts'
import { scanForLeaks } from './leak.ts'
import { HYPE_RE, scanText } from './bullshit-detector.ts'
import { validateEntrypoint } from './spell-entrypoint.ts'
import { parseJson } from './parse-json.ts'
import { must } from './must.ts'
export * from './spell-schema.ts'
import { SPELL_SCHEMA, SPELLBOOK_SCHEMA, SCHOOLS, TIERS, TIER_ALIASES, GQ_ID_RE, MAX_SPELL_LINES, MAX_ACTIVE, MAX_REVIEW_DAYS, FORBIDDEN_UPSTREAM_RE,
  KEBAB_RE } from './spell-schema.ts'

/** Fenced-block languages that count as runnable commands. */
const CMD_LANGS = new Set(['sh', 'bash', 'shell', 'zsh', 'node', 'ts', 'js', 'python', 'py', 'console'])

export type Finding = { spell: string; code: string; msg: string }
export type SpellReport = { id: string; dir: string; findings: Finding[]; lines: number; school?: string; tier?: string; version?: string; reviewBy?: string }
export type Obj = Record<string, unknown>

export const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
/** Lines as a human counts them: a trailing newline does not add one. */
export const countLines = (text: string) => (text.length === 0 ? 0 : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length)
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
export const todayIso = (now: Date = new Date()) => now.toISOString().slice(0, 10)

/** Whole days from `from` to `to` (both YYYY-MM-DD, UTC). */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}
function validDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const t = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s
}

/** Split SPELL.md into prose lines and fenced blocks. */
function fences(text: string): { prose: string[]; blocks: { lang: string; body: string[] }[] } {
  const prose: string[] = [], blocks: { lang: string; body: string[] }[] = []
  let cur: { lang: string; body: string[] } | undefined
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = /^\s*```\s*([A-Za-z0-9_-]*)/.exec(line)
    if (m) { if (cur) { blocks.push(cur); cur = undefined } else cur = { lang: must(m[1]).toLowerCase(), body: [] }; continue }
    if (cur) cur.body.push(line); else prose.push(line)
  }
  if (cur) blocks.push(cur)
  return { prose, blocks }
}

/** Validate a parsed spell.json. Returns messages; empty means well-formed. `id` is the folder name. */
export function validateManifest(m: unknown, id: string, today: string): { code: string; msg: string }[] {
  const out: { code: string; msg: string }[] = []
  const bad = (code: string, msg: string) => out.push({ code, msg })
  if (!isObj(m)) return [{ code: 'manifest', msg: 'spell.json must be a JSON object' }]
  if (m['schema'] !== SPELL_SCHEMA) bad('schema', `schema must be "${SPELL_SCHEMA}"`)
  if (typeof m['id'] !== 'string' || !KEBAB_RE.test(m['id']) || m['id'].length > 64) bad('id', 'id must be kebab-case, at most 64 chars')
  else if (m['id'] !== id) bad('id', `id "${m['id']}" must equal its folder "${id}"`)
  if (typeof m['title'] !== 'string' || m['title'].length < 3 || m['title'].length > 96) bad('title', 'title must be 3-96 chars')
  if (!SCHOOLS.includes(m['school'] as never)) bad('school', `school must be one of ${SCHOOLS.join(' | ')}`)
  if (!TIERS.includes(m['tier'] as never) && !TIER_ALIASES.includes(m['tier'] as never)) bad('tier',
    `tier must be one of ${[...TIERS, ...TIER_ALIASES].join(' | ')}`)
  if (typeof m['version'] !== 'string' || !/^\d+\.\d+\.\d+$/.test(m['version'])) bad('version', 'version must be MAJOR.MINOR.PATCH')
  if (!validDate(m['reviewBy'])) bad('reviewBy', 'reviewBy must be a real YYYY-MM-DD date')
  else {
    const d = daysBetween(today, m['reviewBy'])
    if (d < 0) bad('reviewBy', `reviewBy ${m['reviewBy']} expired ${-d} day(s) before ${today}; re-verify the spell and move the date`)
    else if (d > MAX_REVIEW_DAYS) bad('reviewBy', `reviewBy ${m['reviewBy']} is ${d} days out; the ceiling is ${MAX_REVIEW_DAYS}`)
  }
  const inv = m['invocation']
  if (!isObj(inv)) bad('invocation', 'invocation object required')
  else {
    if (typeof inv['auto'] !== 'boolean' || typeof inv['disableModelInvocation'] !== 'boolean') bad('invocation',
      'invocation.auto and disableModelInvocation must be booleans')
    if (!strArr(inv['triggers']) || inv['triggers'].length < 1 || inv['triggers'].length > 12 || inv['triggers'].some((t) => t.length < 2)) bad('invocation',
      'invocation.triggers needs 1-12 strings of 2+ chars')
    if (!isInt(inv['maxActivePeers']) || inv['maxActivePeers'] < 1 || inv['maxActivePeers'] > MAX_ACTIVE) bad('maxActivePeers',
      `invocation.maxActivePeers must be an integer in 1..${MAX_ACTIVE} (anti-shadowing ceiling)`)
  }
  const mana = m['mana']
  if (!isObj(mana)) bad('mana', 'mana object required')
  else {
    if (!isInt(mana['maxTokens']) || mana['maxTokens'] < 0) bad('mana', 'mana.maxTokens must be an integer >= 0')
    if (mana['promptMaxTokens'] !== undefined && (!isInt(mana['promptMaxTokens']) || mana['promptMaxTokens'] < 1)) bad('mana',
      'mana.promptMaxTokens must be a positive integer')
    if (!isInt(mana['targetCastMs']) || mana['targetCastMs'] < 1) bad('mana', 'mana.targetCastMs must be an integer >= 1')
    if (!['none', 'cheap-rail', 'frontier', 'cross-family'].includes(mana['preferredModelClass'] as string)) bad('mana', 'mana.preferredModelClass invalid')
  }
  const r = m['reagents']
  if (!isObj(r) || !(['binaries', 'paths', 'schemas', 'forbids'] as const).every((k) => strArr(r[k]))) bad('reagents',
    'reagents needs string arrays: binaries, paths, schemas, forbids')
  const c = m['counterspell']
  if (!isObj(c)) bad('counterspell', 'counterspell object required')
  else {
    if (typeof c['machineGate'] !== 'string' || !c['machineGate'] || typeof c['falsifierCmd'] !== 'string' || !c['falsifierCmd']) bad('counterspell',
      'counterspell.machineGate and falsifierCmd must be non-empty strings')
    if (c['exitContract'] !== '0=pass,1=falsified,2=unmeasurable') bad('counterspell', 'counterspell.exitContract must be "0=pass,1=falsified,2=unmeasurable"')
    if (!['cli', 'pglite', 'pg16', 'browser', 'recording'].includes(c['realArtifactTier'] as string)) bad('counterspell',
      'counterspell.realArtifactTier must be cli | pglite | pg16 | browser | recording')
  }
  const a = m['ablation']
  if (!isObj(a)) bad('ablation', 'ablation object required')
  else {
    if (!['untested', 'passed', 'disenchanted'].includes(a['status'] as string)) bad('ablation', 'ablation.status must be untested | passed | disenchanted')
    if (!(a['receiptPath'] === null || typeof a['receiptPath'] === 'string')) bad('ablation', 'ablation.receiptPath must be a string or null')
    for (const k of ['deltaPassRatePp', 'deltaCostPct']) if (!(a[k] === null || typeof a[k] === 'number')) bad('ablation',
      `ablation.${k} must be a number or null`)
    if (a['status'] === 'passed' && a['receiptPath'] === null) bad('ablation', 'ablation.status "passed" needs a receiptPath')
  }
  const l = m['lineage']
  if (!isObj(l)) bad('lineage', 'lineage object required')
  else {
    if (!strArr(l['peopleGraphIds'])) bad('lineage', 'lineage.peopleGraphIds must be a string array')
    for (const k of ['upstreamRepo', 'upstreamCommit']) if (!(l[k] === null || typeof l[k] === 'string')) bad('lineage',
      `lineage.${k} must be a string or null`)
    if (typeof l['upstreamRepo'] === 'string' && FORBIDDEN_UPSTREAM_RE.test(l['upstreamRepo'])) bad('lineage',
      `lineage.upstreamRepo "${l['upstreamRepo']}" is a restricted/unlicensed repo; use clean-room SISO lineage`)
    if (typeof l['license'] !== 'string' || !l['license']) bad('lineage', 'lineage.license required')
  }
  if (m['godQuestionIds'] !== undefined && !(strArr(m['godQuestionIds']) && m['godQuestionIds'].every((g) => GQ_ID_RE.test(g)))) bad('godQuestionIds',
    'godQuestionIds must match (M|P)?GQ-[A-Z0-9-]+')
  const e = m['evolution']
  if (!isObj(e)) bad('evolution', 'evolution object required')
  else {
    if (!(e['aftercastSubSpell'] === null || typeof e['aftercastSubSpell'] === 'string')) bad('evolution',
      'evolution.aftercastSubSpell must be a string or null')
    if (typeof e['autoEvolve'] !== 'boolean') bad('evolution', 'evolution.autoEvolve must be boolean')
    if (!isInt(e['maxLinesHardCap']) || e['maxLinesHardCap'] < 20 || e['maxLinesHardCap'] > MAX_SPELL_LINES) bad('evolution',
      `evolution.maxLinesHardCap must be an integer in 20..${MAX_SPELL_LINES}`)
    if (!['direct-on-green', 'ablation-gated', 'human-or-meta-gate'].includes(e['promotionPolicy'] as string)) bad('evolution',
      'evolution.promotionPolicy invalid')
    if (e['recursionDepthLimit'] !== 0) bad('recursionDepthLimit', 'evolution.recursionDepthLimit must be exactly 0 (anti-fork-bomb fuse)')
  }
  if (m['entrypoint'] !== undefined) for (const f of validateEntrypoint(m['entrypoint'])) bad(f.code, f.msg)
  if (m['compilesToCantrip'] !== undefined && typeof m['compilesToCantrip'] !== 'boolean') bad('compilesToCantrip', 'compilesToCantrip must be boolean')
  if (typeof m['spellSha256'] !== 'string' || !/^[a-f0-9]{64}$/.test(m['spellSha256'])) bad('spellSha256', 'spellSha256 must be 64 lowercase hex chars')
  const known = new Set(['schema', 'id', 'title', 'school', 'tier', 'version', 'reviewBy', 'invocation', 'mana', 'reagents', 'counterspell', 'ablation',
    'lineage', 'godQuestionIds', 'evolution', 'entrypoint', 'compilesToCantrip', 'spellSha256'])
  for (const k of Object.keys(m)) if (!known.has(k)) bad('manifest', `unknown manifest key "${k}"`)
  return out
}

/** Validate the SPELL.md text against its manifest: seal, size, frontmatter agreement, a command block, anti-hype. */
function validateSpellText(text: string, m: Obj, id: string): { code: string; msg: string }[] {
  const out: { code: string; msg: string }[] = []
  const bad = (code: string, msg: string) => out.push({ code, msg })
  const lines = countLines(text)
  const cap = isObj(m['evolution']) && isInt(m['evolution']['maxLinesHardCap']) ? Math.min(m['evolution']['maxLinesHardCap'], MAX_SPELL_LINES) : MAX_SPELL_LINES
  if (lines > MAX_SPELL_LINES) bad('lines', `SPELL.md is ${lines} lines; the hard ceiling is ${MAX_SPELL_LINES}`)
  else if (lines > cap) bad('lines', `SPELL.md is ${lines} lines; its evolution.maxLinesHardCap is ${cap}`)
  if (typeof m['spellSha256'] === 'string' && sha256(text) !== m['spellSha256']) bad('sha256',
    `SPELL.md digest ${sha256(text).slice(0, 12)}… does not match spell.json spellSha256 ${m['spellSha256'].slice(0, 12)}…; reseal after a reviewed edit`)
  const fm = parseFrontmatter(text)
  for (const e of fm.errors) bad('frontmatter', e)
  if (fm.errors.length === 0) {
    if (fm.data['name'] !== id) bad('frontmatter', `frontmatter name "${String(fm.data['name'])}" must equal "${id}"`)
    if (typeof fm.data['description'] !== 'string' || !fm.data['description']) bad('frontmatter', 'frontmatter description required')
    if (fm.data['school'] !== m['school']) bad('frontmatter', 'frontmatter school must match spell.json')
    if (fm.data['tier'] !== m['tier']) bad('frontmatter', 'frontmatter tier must match spell.json')
    if (fm.data['reviewBy'] !== m['reviewBy']) bad('frontmatter', 'frontmatter reviewBy must match spell.json')
    const dmi = fm.data['disable-model-invocation']
    if (isObj(m['invocation']) && String(dmi) !== String(m['invocation']['disableModelInvocation'])) bad('frontmatter',
      'frontmatter disable-model-invocation must match invocation.disableModelInvocation')
  }
  const { prose, blocks } = fences(text)
  const runnable = blocks.some((b) => CMD_LANGS.has(b.lang) && b.body.some((l) => l.trim() !== '' && !l.trim().startsWith('#')))
  if (!runnable) bad('command-block', 'SPELL.md needs at least one fenced sh/bash/node/ts command block with an executable line')
  for (const [i, line] of prose.entries()) {
    if (line.includes('!')) bad('slop', `prose line ${i + 1} contains "!"; state bounds, not enthusiasm`)
    const h = HYPE_RE.exec(line)
    if (h) bad('slop', `prose line ${i + 1} uses hype word "${h[0]}"`)
  }
  for (const bs of scanText(text, `${id}/SPELL.md`)) {
    if (bs.rule !== 'slop') bad(bs.rule, `line ${bs.line}: ${bs.rule} "${bs.match}"`)
  }
  for (const f of scanForLeaks(text)) bad('leak', `leak scan: ${f.kind}/${f.rule}`)
  return out
}

export function listSpellIds(root: string): string[] {
  const dir = join(root, 'spells')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory()).toSorted()
}

export function verifySpell(root: string, id: string, today = todayIso()): SpellReport {
  const dir = join(root, 'spells', id)
  const rep: SpellReport = { id, dir, findings: [], lines: 0 }
  const add = (code: string, msg: string) => rep.findings.push({ spell: id, code, msg })
  if (!KEBAB_RE.test(id)) add('id', `folder "${id}" must be kebab-case`)
  const mdPath = join(dir, 'SPELL.md'), jsonPath = join(dir, 'spell.json')
  if (!existsSync(mdPath)) add('missing', 'SPELL.md missing')
  if (!existsSync(jsonPath)) add('missing', 'spell.json missing')
  if (rep.findings.some((f) => f.code === 'missing')) return rep
  const text = readFileSync(mdPath, 'utf8')
  rep.lines = countLines(text)
  let m: unknown
  try { m = parseJson(readFileSync(jsonPath, 'utf8')) } catch (e) { add('manifest', `spell.json is not valid JSON: ${(e as Error).message}`); return rep }
  for (const f of validateManifest(m, id, today)) add(f.code, f.msg)
  if (isObj(m)) {
    for (const f of validateSpellText(text, m, id)) add(f.code, f.msg)
    Object.assign(rep, { school: m['school'], tier: m['tier'], version: m['version'], reviewBy: m['reviewBy'] })
  }
  return rep
}

export type Spellbook = { schema: string; id: string; title: string; maxActive: number; spells: string[] }
const isSpellbook = (v: unknown): v is Spellbook => isObj(v) && typeof v['schema'] === 'string' && typeof v['id'] === 'string'
  && typeof v['title'] === 'string' && isInt(v['maxActive']) && strArr(v['spells'])
/** The spellbook is `spells/spellbook.json`; without one, every spell folder is the implicit book. */
export function loadSpellbook(root: string): { book: Spellbook; findings: Finding[] } {
  const ids = listSpellIds(root)
  const findings: Finding[] = []
  const bad = (code: string, msg: string) => findings.push({ spell: 'spellbook', code, msg })
  const path = join(root, 'spells', 'spellbook.json')
  let book: Spellbook = { schema: SPELLBOOK_SCHEMA, id: 'default', title: 'Default spellbook', maxActive: MAX_ACTIVE, spells: ids }
  if (existsSync(path)) {
    let raw: unknown
    try { raw = parseJson(readFileSync(path, 'utf8')) } catch (e) { bad('spellbook', `spellbook.json is not valid JSON: ${(e as Error).message}`);
      return { book, findings } }
    if (!isObj(raw)) { bad('spellbook', 'spellbook.json must be an object'); return { book, findings } }
    if (raw['schema'] !== SPELLBOOK_SCHEMA) bad('spellbook', `schema must be "${SPELLBOOK_SCHEMA}"`)
    if (typeof raw['id'] !== 'string' || !KEBAB_RE.test(raw['id'])) bad('spellbook', 'id must be kebab-case')
    if (typeof raw['title'] !== 'string' || raw['title'].length < 3) bad('spellbook', 'title required')
    if (!isInt(raw['maxActive']) || raw['maxActive'] < 1 || raw['maxActive'] > MAX_ACTIVE) bad('spellbook', `maxActive must be an integer in 1..${MAX_ACTIVE}`)
    if (!strArr(raw['spells'])) bad('spellbook', 'spells must be a string array')
    for (const k of Object.keys(raw)) if (!['schema', 'id', 'title', 'maxActive', 'spells'].includes(k)) bad('spellbook', `unknown key "${k}"`)
    if (findings.length) return { book, findings }
    if (!isSpellbook(raw)) { bad('spellbook', 'spellbook.json does not have the spellbook shape'); return { book, findings } }
    book = raw
    if (new Set(book.spells).size !== book.spells.length) bad('spellbook', 'spells lists a spell twice')
    for (const s of book.spells) if (!ids.includes(s)) bad('spellbook', `lists "${s}" but spells/${s}/ does not exist`)
    // With a grimoires/ catalog the book is only the default grimoire; the catalog's orphan check owns "every spell is listed somewhere".
    if (!existsSync(join(root, 'grimoires'))) for (const s of ids) if (!book.spells.includes(s)) bad('spellbook',
      `spells/${s}/ exists but is not listed; list it or delete it`)
  }
  if (book.spells.length > Math.min(book.maxActive, MAX_ACTIVE)) bad('spellbook',
    `${book.spells.length} active spells exceeds the ceiling of ${Math.min(book.maxActive, MAX_ACTIVE)}`)
  return { book, findings }
}

export type VerifyReport = { root: string; spells: SpellReport[]; findings: Finding[]; ok: boolean }
export function verifySpells(root: string, today = todayIso()): VerifyReport {
  const spells = listSpellIds(root).map((id) => verifySpell(root, id, today))
  const findings = [...loadSpellbook(root).findings, ...spells.flatMap((s) => s.findings)]
  return { root, spells, findings, ok: findings.length === 0 }
}
