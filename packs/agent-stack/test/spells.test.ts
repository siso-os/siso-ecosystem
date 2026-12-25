import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { countLines, loadSpellbook, sha256, validateManifest, verifySpells } from '../src/spells.ts'
import { ALL_SPELLS, FLAGSHIP, TODAY, codes, copySpells, edit, readJson } from './spells-helpers.ts'
import { must } from '../src/must.ts'

// ---- the shipped spells ----
test('all shipped spells verify clean and the three flagships sit inside their size and school contracts', () => {
  const rep = verifySpells(ROOT, TODAY)
  assert.deepEqual(rep.findings, [])
  assert.deepEqual(rep.spells.map((s) => s.id), ALL_SPELLS)
  const by = Object.fromEntries(rep.spells.map((s) => [s.id, s]))
  assert.equal(must(by['superintelligence']).school, 'meta-magic'); assert.equal(must(by['superintelligence']).tier, 'T2-high');
    assert.ok(must(by['superintelligence']).lines <= 90)
  assert.equal(must(by['spell-evolve']).school, 'meta-magic'); assert.equal(must(by['spell-evolve']).tier, 'T1-ritual');
    assert.ok(must(by['spell-evolve']).lines <= 65)
  assert.equal(must(by['siso-poteto-mode']).school, 'transmutation'); assert.equal(must(by['siso-poteto-mode']).tier, 'T2-high');
    assert.ok(must(by['siso-poteto-mode']).lines <= 75)
})

test('every shipped manifest (all 42) is sealed with a real SHA-256 and carries the anti-fork-bomb fuse', () => {
  for (const id of ALL_SPELLS) {
    const m = readJson(join(ROOT, 'spells', id, 'spell.json'))
    assert.equal(m['spellSha256'], sha256(readFileSync(join(ROOT, 'spells', id, 'SPELL.md'))))
    assert.equal(m['evolution']['recursionDepthLimit'], 0)
    assert.ok(m['invocation']['maxActivePeers'] >= 1 && m['invocation']['maxActivePeers'] <= 7)
  }
  assert.equal(loadSpellbook(ROOT).book.schema, 'siso.spellbook/1')
})

test('superintelligence taps realms lazily and spell-evolve states its ratchet', () => {
  const si = readFileSync(join(ROOT, 'spells/superintelligence/SPELL.md'), 'utf8')
  for (const needle of ['siso-corpus', 'siso-people-graph-data', 'query_spellbook.py', 'spell-evolve', 'Lakatos', 'Taleb', 'Pearl']) assert
    .ok(si.includes(needle), `superintelligence lacks ${needle}`)
  const ev = readFileSync(join(ROOT, 'spells/spell-evolve/SPELL.md'), 'utf8')
  for (const needle of ['<= 120', 'tombstones.jsonl', 'Rule-of-Three', 'recursionDepth === 0', '$0']) assert.ok(ev.includes(needle),
    `spell-evolve lacks ${needle}`)
})

// ---- planted failures ----
test('a corrupted SHA-256 seal is refused', () => {
  const root = copySpells()
  edit(root, 'superintelligence', (_t, m) => ({ m: { ...m, spellSha256: '0'.repeat(64) } }), false)
  assert.ok(codes(root, 'superintelligence').includes('sha256'))
})

test('an edit to SPELL.md without resealing is refused', () => {
  const root = copySpells()
  edit(root, 'superintelligence', (t) => ({ text: `${t}\nExtra line.\n` }), false)
  assert.ok(codes(root, 'superintelligence').includes('sha256'))
})

test('more than 120 lines is refused even when sealed', () => {
  const root = copySpells()
  edit(root, 'spell-evolve', (t) => ({ text: `${t}${'Filler sentence.\n'.repeat(80)}` }))
  assert.ok(codes(root, 'spell-evolve').includes('lines'))
  assert.ok(countLines(readFileSync(join(root, 'spells/spell-evolve/SPELL.md'), 'utf8')) > 120)
})

test('maxActivePeers above 7 or below 1 is refused', () => {
  for (const peers of [8, 0]) {
    const root = copySpells()
    edit(root, 'superintelligence', (_t, m) => ({ m: { ...m, invocation: { ...m.invocation, maxActivePeers: peers } } }))
    assert.ok(codes(root, 'superintelligence').includes('maxActivePeers'), `peers=${peers}`)
  }
})

test('recursionDepthLimit other than 0 is refused', () => {
  const root = copySpells()
  edit(root, 'spell-evolve', (_t, m) => ({ m: { ...m, evolution: { ...m.evolution, recursionDepthLimit: 1 } } }))
  assert.ok(codes(root, 'spell-evolve').includes('recursionDepthLimit'))
})

test('a banned hype word in prose is refused, but the same word inside a code block is not', () => {
  const root = copySpells()
  edit(root, 'superintelligence', (t) => ({ text: t.replace('Spend tokens where', 'This revolutionary kernel spends tokens where') }))
  assert.ok(codes(root, 'superintelligence').includes('slop'))
  const ok = copySpells()
  edit(ok, 'superintelligence', (t) => ({ text: t.replace('```sh\n', '```sh\n# revolutionary seamless!\n') }))
  assert.deepEqual(codes(ok, 'superintelligence'), [])
})

test('an exclamation mark in prose is refused', () => {
  const root = copySpells()
  edit(root, 'spell-evolve', (t) => ({ text: t.replace('# spell-evolve\n', '# spell-evolve\n\nShip it!\n') }))
  assert.ok(codes(root, 'spell-evolve').includes('slop'))
})

test('a spell with no executable command block is refused', () => {
  const root = copySpells()
  edit(root, 'spell-evolve', (t) => ({ text: t.replace(/```sh[\s\S]*?```/g, '```text\nnot a command\n```') }))
  assert.ok(codes(root, 'spell-evolve').includes('command-block'))
})

test('id must equal the folder and be kebab-case', () => {
  const root = copySpells()
  edit(root, 'spell-evolve', (_t, m) => ({ m: { ...m, id: 'Spell_Evolve' } }))
  assert.ok(codes(root, 'spell-evolve').includes('id'))
  const other = copySpells()
  edit(other, 'spell-evolve', (_t, m) => ({ m: { ...m, id: 'superintelligence' } }))
  assert.ok(codes(other, 'spell-evolve').includes('id'))
})

test('reviewBy must be a real date, not expired and at most 90 days out', () => {
  const m = readJson(join(ROOT, 'spells/spell-evolve/spell.json'))
  const msgs = (reviewBy: string, today = TODAY) =>
    validateManifest({ ...m, reviewBy }, 'spell-evolve', today).filter((f) => f.code === 'reviewBy').map((f) => f.msg)
  assert.deepEqual(msgs('2027-03-14'), [])
  assert.match(must(msgs('2026-12-13')[0]), /expired/)
  assert.match(must(msgs('2027-03-15')[0]), /91 days out/)
  assert.match(must(msgs('2027-02-30')[0]), /real YYYY-MM-DD/)
  assert.match(must(msgs('soon')[0]), /real YYYY-MM-DD/)
  assert.match(must(msgs('2027-03-14', '2027-03-15')[0]), /expired/)
})

test('a missing manifest key, an unknown key and a wrong schema are refused', () => {
  const m = readJson(join(ROOT, 'spells/spell-evolve/spell.json'))
  const { counterspell: _c, ...noCounter } = m
  assert.ok(validateManifest(noCounter, 'spell-evolve', TODAY).some((f) => f.code === 'counterspell'))
  assert.ok(validateManifest({ ...m, extra: 1 }, 'spell-evolve', TODAY).some((f) => /unknown manifest key/.test(f.msg)))
  assert.ok(validateManifest({ ...m, schema: 'siso.spell/2' }, 'spell-evolve', TODAY).some((f) => f.code === 'schema'))
  assert.ok(validateManifest({ ...m, school: 'necromancy' }, 'spell-evolve', TODAY).some((f) => f.code === 'school'))
  assert.ok(validateManifest({ ...m, tier: 'T9' }, 'spell-evolve', TODAY).some((f) => f.code === 'tier'))
})

test('frontmatter must agree with the manifest', () => {
  const root = copySpells()
  edit(root, 'spell-evolve', (t) => ({ text: t.replace('school: meta-magic', 'school: evocation') }))
  assert.ok(codes(root, 'spell-evolve').includes('frontmatter'))
})

test('a spellbook with more than 7 active spells is refused', () => {
  const root = copySpells()
  const ids = [...FLAGSHIP]
  for (let i = 0; i < 5; i++) {
    const id = `extra-${i}`
    cpSync(join(root, 'spells/spell-evolve'), join(root, 'spells', id), { recursive: true })
    edit(root, id, (t, m) => ({ text: t.replace('name: spell-evolve', `name: ${id}`), m: { ...m, id } }))
    ids.push(id)
  }
  writeFileSync(join(root, 'spells/spellbook.json'), JSON.stringify({ schema: 'siso.spellbook/1', id: 'big', title: 'Too big', maxActive: 7, spells: ids }))
  assert.ok(loadSpellbook(root).findings.some((f) => /exceeds the ceiling/.test(f.msg)))
  assert.equal(verifySpells(root, TODAY).ok, false)
})

test('an unlisted spell folder or a ghost entry in the spellbook is refused', () => {
  const root = copySpells()
  rmSync(join(root, 'grimoires'), { recursive: true }) // without a grimoire catalog the spellbook must list every spell
  writeFileSync(join(root, 'spells/spellbook.json'),
    JSON.stringify({ schema: 'siso.spellbook/1', id: 'b', title: 'Book', maxActive: 7, spells: ['superintelligence', 'ghost'] }))
  const msgs = loadSpellbook(root).findings.map((f) => f.msg).join('\n')
  assert.match(msgs, /ghost/)
  assert.match(msgs, /spell-evolve.*not listed/)
})
