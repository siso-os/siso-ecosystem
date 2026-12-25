import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { ObservationError, coalesceObservations, compileSpells, lockRelFor, recordObservation, sha256 } from '../src/spells.ts'
import { main } from '../bin/siso-spell.ts'
import { mkTmp } from './helpers.ts'
import { FLAGSHIP, GRIMOIRES, TODAY, copySpells, edit, quiet, readJson } from './spells-helpers.ts'
import { must } from '../src/must.ts'

// ---- zero-copy compiler ----
test('compile projects canonical SPELL.md as relative symlinks for claude and codex and writes a deterministic lock', () => {
  const target = mkTmp('siso-grimoire-')
  const res = compileSpells({ source: ROOT, target, today: TODAY })
  assert.equal(res.ok, true, JSON.stringify(res.findings))
  for (const id of FLAGSHIP) for (const dir of ['.claude/skills', '.agents/skills']) {
    const link = join(target, dir, id, 'SKILL.md')
    assert.ok(lstatSync(link).isSymbolicLink(), `${link} must be a symlink`)
    assert.ok(!readlinkSync(link).startsWith('/'), 'link must be relative')
    assert.equal(realpathSync(link), realpathSync(join(ROOT, 'spells', id, 'SPELL.md')))
  }
  const lock = readFileSync(join(target, lockRelFor(ROOT)), 'utf8')
  const parsed = JSON.parse(lock)
  assert.equal(parsed.schema, 'siso.grimoire.lock/1')
  assert.deepEqual(parsed.spells.map((s: { id: string }) => s.id), FLAGSHIP)
  for (const s of parsed.spells) assert.equal(s.spellSha256, sha256(readFileSync(join(ROOT, 'spells', s.id, 'SPELL.md'))))
  // Second run is a no-op, byte-identical lock.
  const again = compileSpells({ source: ROOT, target, today: TODAY })
  assert.ok(again.actions.every((a) => a.op === 'keep'), JSON.stringify(again.actions))
  assert.equal(readFileSync(join(target, lockRelFor(ROOT)), 'utf8'), lock)
})

test('--targets limits the projection and --dry-run writes nothing', () => {
  const target = mkTmp('siso-grimoire-')
  const dry = compileSpells({ source: ROOT, target, today: TODAY, dryRun: true })
  assert.ok(dry.ok && dry.actions.some((a) => a.op === 'link'))
  assert.equal(existsSync(join(target, '.claude')), false)
  assert.equal(existsSync(join(target, '.siso')), false)
  compileSpells({ source: ROOT, target, today: TODAY, targets: ['claude'] })
  assert.ok(existsSync(join(target, '.claude/skills/spell-evolve/SKILL.md')))
  assert.equal(existsSync(join(target, '.agents')), false)
})

test('--check detects missing links, a stale lock, a retargeted link and passes when in sync', () => {
  const target = mkTmp('siso-grimoire-')
  assert.equal(compileSpells({ source: ROOT, target, today: TODAY, check: true }).ok, false, 'nothing compiled yet')
  assert.equal(existsSync(join(target, '.claude')), false, '--check never writes')
  compileSpells({ source: ROOT, target, today: TODAY })
  assert.equal(compileSpells({ source: ROOT, target, today: TODAY, check: true }).ok, true)

  rmSync(join(target, '.agents/skills/superintelligence/SKILL.md'))
  const missing = compileSpells({ source: ROOT, target, today: TODAY, check: true })
  assert.equal(missing.ok, false)
  assert.ok(missing.findings.some((f) => f.code === 'drift' && /superintelligence/.test(f.msg)))
  compileSpells({ source: ROOT, target, today: TODAY })

  const lockPath = join(target, lockRelFor(ROOT))
  writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace(/"spellSha256": "[a-f0-9]{8}/, '"spellSha256": "00000000'))
  assert.ok(compileSpells({ source: ROOT, target, today: TODAY, check: true }).findings.some((f) => f.msg.includes('.lock.json')))
  compileSpells({ source: ROOT, target, today: TODAY })
  assert.equal(compileSpells({ source: ROOT, target, today: TODAY, check: true }).ok, true)
})

test('compile never overwrites a real SKILL.md or a foreign symlink, and refuses an invalid grimoire', () => {
  const target = mkTmp('siso-grimoire-')
  mkdirSync(join(target, '.claude/skills/superintelligence'), { recursive: true })
  writeFileSync(join(target, '.claude/skills/superintelligence/SKILL.md'), 'mine\n')
  const res = compileSpells({ source: ROOT, target, today: TODAY })
  assert.equal(res.ok, false)
  assert.ok(res.findings.some((f) => f.code === 'conflict'))
  assert.equal(readFileSync(join(target, '.claude/skills/superintelligence/SKILL.md'), 'utf8'), 'mine\n')

  const broken = copySpells()
  edit(broken, 'superintelligence', (_t, m) => ({ m: { ...m, spellSha256: 'f'.repeat(64) } }), false)
  const clean = mkTmp('siso-grimoire-')
  const bad = compileSpells({ source: broken, target: clean, today: TODAY })
  assert.equal(bad.ok, false)
  assert.equal(existsSync(join(clean, '.claude')), false, 'nothing is projected from an invalid grimoire')
})

test('a spell removed from the spellbook has its links retired on the next compile;', () => {
  const source = copySpells(), target = mkTmp('siso-grimoire-')
  compileSpells({ source, target, today: TODAY })
  for (const g of GRIMOIRES) {
    const gm = readJson(join(source, `grimoires/${g}.json`))
    writeFileSync(join(source, `grimoires/${g}.json`), JSON.stringify({ ...gm, spells: gm['spells'].filter((s: string) => s !== 'siso-poteto-mode') }))
  }
  const book = readJson(join(source, 'spells/spellbook.json'))
  rmSync(join(source, 'spells/siso-poteto-mode'), { recursive: true })
  writeFileSync(join(source, 'spells/spellbook.json'), JSON.stringify({ ...book, spells: ['spell-evolve', 'superintelligence'] }))
  const res = compileSpells({ source, target, today: TODAY })
  assert.equal(res.ok, true, JSON.stringify(res.findings))
  assert.equal(existsSync(join(target, '.claude/skills/siso-poteto-mode/SKILL.md')), false)
  assert.ok(existsSync(join(target, '.claude/skills/spell-evolve/SKILL.md')))
})

// ---- aftercast observations ----
test('recordObservation appends one JSON line and rejects bad kinds, ids and multi-kilobyte evidence', () => {
  const log = join(mkTmp('siso-obs-'), '.siso/spell-observations.jsonl')
  const o = recordObservation(log, { spellId: 'superintelligence', kind: 'reagent', evidence: 'corpus-query.ts: not found', proposedDelta: 'fix path',
    now: new Date('2026-12-14T06:00:00.123Z') })
  assert.equal(o.ts, '2026-12-14T06:00:00Z')
  const text = readFileSync(log, 'utf8')
  assert.equal(text.split('\n').filter(Boolean).length, 1)
  assert.deepEqual(JSON.parse(text), o)
  assert.throws(() => recordObservation(log, { spellId: 'superintelligence', kind: 'vibes', evidence: 'x', proposedDelta: 'y' }), ObservationError)
  assert.throws(() => recordObservation(log, { spellId: 'Bad Id', kind: 'scar', evidence: 'x', proposedDelta: 'y' }), ObservationError)
  assert.throws(() => recordObservation(log, { spellId: 'spell-evolve', kind: 'scar', evidence: 'x'.repeat(501), proposedDelta: 'y' }), /500/)
  assert.throws(() => recordObservation(log, { spellId: 'spell-evolve', kind: 'scar', evidence: '', proposedDelta: 'y' }), /required/)
  assert.equal(readFileSync(log, 'utf8').split('\n').filter(Boolean).length, 1, 'rejected observations write nothing')
})

test('multi-line evidence is flattened so the log stays one observation per line', () => {
  const log = join(mkTmp('siso-obs-'), 'obs.jsonl')
  recordObservation(log, { spellId: 'spell-evolve', kind: 'scar', evidence: 'line one\nline two', proposedDelta: 'tighten' })
  assert.equal(readFileSync(log, 'utf8').trimEnd().split('\n').length, 1)
  assert.equal(JSON.parse(readFileSync(log, 'utf8')).evidence, 'line one line two')
})

test('coalesceObservations groups pending observations per spell for one steward run', () => {
  const log = join(mkTmp('siso-obs-'), 'obs.jsonl')
  const add = (spellId: string, kind: string) => recordObservation(log, { spellId, kind, evidence: `ev ${kind}`, proposedDelta: 'd' })
  add('superintelligence', 'scar'); add('spell-evolve', 'shortcut'); add('superintelligence', 'cross-realm'); add('superintelligence', 'scar')
  writeFileSync(log, `${readFileSync(log, 'utf8')}not json\n${JSON.stringify({ spellId: 'spell-evolve', kind: 'scar', consumed: true })}\n`)
  const { batches, skipped } = coalesceObservations(log)
  assert.equal(skipped, 1)
  assert.deepEqual(batches.map((b) => [b.spellId, b.count]), [['spell-evolve', 1], ['superintelligence', 3]])
  assert.deepEqual(must(batches[1]).kinds, { scar: 2, 'cross-realm': 1 })
  assert.equal(coalesceObservations(join(mkTmp('siso-obs-'), 'none.jsonl')).batches.length, 0)
})

// ---- CLI exit codes ----
test('CLI: verify exits 0 clean, 1 on findings, 2 on usage; compile --check exits 1 on drift', () => {
  assert.equal(quiet(() => main(['verify', ROOT, '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['verify', ROOT, '--json', '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['verify', ROOT, '--today', '2028-01-01'])), 1, 'every flagship spell is expired by then')
  assert.equal(quiet(() => main([])), 2)
  assert.equal(quiet(() => main(['frobnicate'])), 2)
  assert.equal(quiet(() => main(['verify', '--nope'])), 2)
  assert.equal(quiet(() => main(['verify', mkTmp('siso-empty-')])), 2)
  assert.equal(quiet(() => main(['compile', mkTmp('siso-t-')])), 2, 'compile needs --source')

  const target = mkTmp('siso-grimoire-')
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--dry-run', '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--check', '--today', TODAY])), 1)
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--check', '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--targets', 'vim'])), 2)
  assert.equal(quiet(() => main(['compile', target, '--source', ROOT, '--dry-run', '--check'])), 2)
})

test('CLI: observe and coalesce round-trip through a log file; list and inspect work', () => {
  const log = join(mkTmp('siso-obs-'), 'o.jsonl')
  assert.equal(quiet(() => main(['observe', '--spell', 'superintelligence', '--kind', 'scar', '--evidence', 'e', '--delta', 'd', '--log', log])), 0)
  assert.equal(quiet(() => main(['observe', '--spell', 'superintelligence', '--kind', 'nope', '--evidence', 'e', '--delta', 'd', '--log', log])), 1)
  assert.equal(quiet(() => main(['observe', '--spell', 'superintelligence'])), 2)
  assert.equal(quiet(() => main(['coalesce', '--log', log])), 0)
  assert.equal(quiet(() => main(['list'])), 0)
  assert.equal(quiet(() => main(['inspect', 'spell-evolve', '--today', TODAY])), 0)
  assert.equal(quiet(() => main(['inspect', 'no-such-spell'])), 2)
})

test('CLI: seal rewrites the digest after a reviewed edit', () => {
  const root = copySpells()
  writeFileSync(join(root, 'spells/spell-evolve/SPELL.md'), `${readFileSync(join(root, 'spells/spell-evolve/SPELL.md'), 'utf8')}\nOne more rule.\n`)
  assert.equal(quiet(() => main(['verify', root, '--today', TODAY])), 1)
  assert.equal(quiet(() => main(['seal', 'spell-evolve', '--source', root])), 0)
  assert.equal(quiet(() => main(['verify', root, '--today', TODAY])), 0)
})
