import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { compileSpells, loadGrimoires, lockRelFor, verifyCatalog } from '../src/spells.ts'
import { main } from '../bin/siso-spell.ts'
import { mkTmp } from './helpers.ts'
import { ALL_SPELLS, FLAGSHIP, GRIMOIRES, TODAY, copySpells, quiet, readJson } from './spells-helpers.ts'
import { must } from '../src/must.ts'

// ---- role grimoires ----
const gpath = (root: string, name: string) => join(root, 'grimoires', `${name}.json`)
const gfind = (root: string) => verifyCatalog(root, TODAY).findings.map((f) => `${f.code}: ${f.msg}`).join('\n')

type Lock = { spellbook: string; spells: { id: string }[] }

test('the shipped catalog holds 43 spells in 10 grimoires of 1..7 peers with no orphan', () => {
  const rep = verifyCatalog(ROOT, TODAY)
  assert.deepEqual(rep.findings, [])
  assert.equal(ALL_SPELLS.length, 43)
  assert.deepEqual(rep.grimoires.map((g) => g.id), GRIMOIRES)
  for (const g of rep.grimoires) assert.ok(g.spells.length >= 1 && g.spells.length <= 7, g.id)
  assert.deepEqual([...new Set(rep.grimoires.flatMap((g) => g.spells))].toSorted(), ALL_SPELLS)
})

test('a grimoire of 8 spells, a ghost spell, a duplicate, a wrong id and an unknown key are all refused', () => {
  const root = copySpells()
  const base = readJson(gpath(root, 'core'))
  writeFileSync(gpath(root, 'core'), JSON.stringify({ ...base, spells: [...base['spells'], 'bedrock-hub'] }))
  assert.match(gfind(root), /8 spells; a grimoire holds 1\.\.7/)
  writeFileSync(gpath(root, 'core'), JSON.stringify({ ...base, spells: [...base['spells'].slice(0, 6), 'ghost'] }))
  assert.match(gfind(root), /ghost/)
  writeFileSync(gpath(root, 'core'), JSON.stringify({ ...base, spells: ['correct', 'correct'] }))
  assert.match(gfind(root), /twice/)
  writeFileSync(gpath(root, 'core'), JSON.stringify({ ...base, id: 'other', extra: 1 }))
  assert.match(gfind(root), /must equal its file name/)
  assert.match(gfind(root), /unknown key "extra"/)
  writeFileSync(gpath(root, 'core'), JSON.stringify({ ...base, spells: [] }))
  assert.match(gfind(root), /0 spells/)
  writeFileSync(gpath(root, 'core'), '{nope')
  assert.match(gfind(root), /not valid JSON/)
})

test('a spell that belongs to no grimoire is an orphan and verify fails', () => {
  const root = copySpells()
  const g = readJson(gpath(root, 'infra-compute'))
  writeFileSync(gpath(root, 'infra-compute'), JSON.stringify({ ...g, spells: g['spells'].filter((s: string) => s !== 'infra-gcp-spot') }))
  assert.match(gfind(root), /orphan: spells\/infra-gcp-spot\/ belongs to no grimoire/)
  assert.equal(quiet(() => main(['verify', root, '--today', TODAY])), 1)
})

test('compile --grimoire projects only that role bundle and the lock names it', () => {
  const target = mkTmp('siso-grimoire-')
  const res = compileSpells({ source: ROOT, target, today: TODAY, grimoire: 'infra-compute' })
  assert.equal(res.ok, true, JSON.stringify(res.findings))
  const want = readJson(gpath(ROOT, 'infra-compute'))['spells'].slice().toSorted()
  const lock = readJson<Lock>(join(target, lockRelFor(ROOT)))
  assert.equal(lock['spellbook'], 'infra-compute')
  assert.deepEqual(lock.spells.map((s) => s.id), want)
  for (const id of want) for (const dir of ['.claude/skills', '.agents/skills']) {
    const link = join(target, dir, id, 'SKILL.md')
    assert.ok(lstatSync(link).isSymbolicLink())
    assert.equal(realpathSync(link), realpathSync(join(ROOT, 'spells', id, 'SPELL.md')))
  }
  assert.equal(existsSync(join(target, '.claude/skills/superintelligence')), false, 'spells outside the grimoire are not projected')
  assert.equal(compileSpells({ source: ROOT, target, today: TODAY, grimoire: 'infra-compute', check: true }).ok, true)
})

test('switching grimoire retires the old links; an unknown grimoire or an oversized one compiles nothing', () => {
  const target = mkTmp('siso-grimoire-')
  compileSpells({ source: ROOT, target, today: TODAY, grimoire: 'infra-compute' })
  assert.equal(compileSpells({ source: ROOT, target, today: TODAY, grimoire: 'core' }).ok, true)
  assert.equal(existsSync(join(target, '.claude/skills/infra-gcp-spot/SKILL.md')), false)
  assert.ok(existsSync(join(target, '.claude/skills/correct/SKILL.md')))
  const bad = compileSpells({ source: ROOT, target: mkTmp('siso-grimoire-'), today: TODAY, grimoire: 'nope' })
  assert.equal(bad.ok, false); assert.match(must(bad.findings[0]).msg, /no grimoire "nope"/)
  const root = copySpells(), t2 = mkTmp('siso-grimoire-')
  const core = readJson(gpath(root, 'core'))
  writeFileSync(gpath(root, 'core'), JSON.stringify({ ...core, spells: [...core['spells'], 'bedrock-hub'] }))
  assert.equal(compileSpells({ source: root, target: t2, today: TODAY, grimoire: 'core' }).ok, false)
  assert.equal(existsSync(join(t2, '.claude')), false)
  assert.equal(loadGrimoires(root).findings.length, 1)
})

test('CLI: compile --grimoire and the grimoires command; default compile still uses spellbook.json', () => {
  const target = mkTmp('siso-grimoire-')
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--grimoire', 'ui-and-delivery', '--today', TODAY])), 0)
  assert.ok(existsSync(join(target, '.claude/skills/bullshit-detector/SKILL.md')))
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--grimoire', 'ui-and-delivery', '--check', '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['compile', mkTmp('siso-t-'), '--source', ROOT, '--grimoire', 'nope', '--today', TODAY])), 1)
  assert.equal(quiet(() => main(['compile', mkTmp('siso-t-'), '--source', ROOT, '--grimoire'])), 2)
  assert.equal(quiet(() => main(['grimoires'])), 0)
  const dflt = mkTmp('siso-grimoire-')
  assert.equal(quiet(() => main(['compile', dflt, '--source', ROOT, '--today', TODAY])), 0)
  assert.deepEqual(readJson<Lock>(join(dflt, lockRelFor(ROOT))).spells.map((s) => s.id), FLAGSHIP)
})
