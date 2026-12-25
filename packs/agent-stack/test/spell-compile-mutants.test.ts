// The spell compiler: links, locks, drift and conflicts.
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { compileSpells } from '../src/spell-compile.ts'
import { sha256 } from '../src/spells.ts'
import { mkTmp } from './helpers.ts'
import { addGrimoire, grimoire, makeRoot, TODAY } from './spell-fixture.ts'

test('compileSpells links, keeps, relinks, removes and refuses', () => {
  const source = makeRoot(['alpha', 'beta']), target = mkTmp('siso-target-')
  addGrimoire(source, 'core', grimoire('core', ['beta', 'alpha']))
  addGrimoire(source, 'solo', grimoire('solo', ['alpha']))
  const opts = { source, target, today: TODAY, lockName: 'mine', targets: ['codex', 'claude', 'claude'] as ('claude' | 'codex')[] }
  const lockPath = join(target, '.siso/grimoire-mine.lock.json')
  const first = compileSpells({ ...opts, grimoire: 'core' })
  assert.equal(first.ok, true)
  assert.deepEqual(first.findings, [])
  assert.deepEqual(first.actions.map((a) => `${a.op} ${a.path}`), ['link .agents/skills/alpha/SKILL.md', 'link .agents/skills/beta/SKILL.md',
    'link .claude/skills/alpha/SKILL.md', 'link .claude/skills/beta/SKILL.md', 'lock .siso/grimoire-mine.lock.json'])
  const sha = (id: string) => sha256(readFileSync(join(source, 'spells', id, 'SPELL.md')))
  const entry = (id: string) => ({ id, version: '1.0.0', spellSha256: sha(id), links: [`.agents/skills/${id}/SKILL.md`, `.claude/skills/${id}/SKILL.md`] })
  const lock = { schema: 'siso.grimoire.lock/1', spellbook: 'core', targets: ['claude', 'codex'], spells: [entry('alpha'), entry('beta')] }
  assert.deepEqual(first.lock, lock)
  assert.equal(readFileSync(lockPath, 'utf8'), `${JSON.stringify(lock, null, 2)}\n`)
  const link = join(target, '.claude/skills/beta/SKILL.md'), want = readlinkSync(link)
  assert.equal(readFileSync(link, 'utf8'), readFileSync(join(source, 'spells', 'beta', 'SPELL.md'), 'utf8'))
  assert.equal(want.startsWith('..'), true)

  rmSync(link)
  symlinkSync('elsewhere', link)
  const drift = compileSpells({ ...opts, grimoire: 'core', check: true })
  assert.deepEqual(drift.actions.find((a) => a.op === 'drift'), { op: 'drift', path: '.claude/skills/beta/SKILL.md',
    why: `points at elsewhere, want ${want}` })
  assert.equal(readlinkSync(link), 'elsewhere')
  const dry = compileSpells({ ...opts, grimoire: 'core', dryRun: true })
  assert.equal(dry.actions.find((a) => a.path === '.claude/skills/beta/SKILL.md')?.op, 'relink')
  assert.equal(readlinkSync(link), 'elsewhere')
  assert.equal(compileSpells({ ...opts, grimoire: 'core' }).ok, true)
  assert.equal(readlinkSync(link), want)

  const solo = compileSpells({ ...opts, grimoire: 'solo', check: true })
  assert.deepEqual(solo.actions.filter((a) => a.op === 'drift').map((a) => `${a.path}|${a.why}`), [
    '.agents/skills/beta/SKILL.md|spell left the spellbook', '.claude/skills/beta/SKILL.md|spell left the spellbook',
    '.siso/grimoire-mine.lock.json|stale'])
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  const removed = compileSpells({ ...opts, grimoire: 'solo' })
  assert.equal(removed.actions.filter((a) => a.op === 'remove').length, 2)
  assert.equal(existsSync(link), false)
  assert.equal(removed.ok, true)
  writeFileSync(link, 'mine')
  assert.deepEqual(compileSpells({ ...opts, grimoire: 'solo' }).findings, [])

  const real = compileSpells({ ...opts, grimoire: 'core' })
  assert.deepEqual(real.findings, [{ spell: 'beta', code: 'conflict', msg: '.claude/skills/beta/SKILL.md is a real file; refusing to overwrite' }])
  assert.deepEqual(real.actions.find((a) => a.op === 'conflict'), { op: 'conflict', path: '.claude/skills/beta/SKILL.md',
    why: 'real file; not overwritten' })
  assert.equal(readFileSync(link, 'utf8'), 'mine')
  assert.equal(real.ok, false)
  rmSync(link)
  rmSync(lockPath)
  symlinkSync('foreign', link)
  const foreign = compileSpells({ ...opts, grimoire: 'core' })
  assert.deepEqual(foreign.findings, [{ spell: 'beta', code: 'conflict', msg: '.claude/skills/beta/SKILL.md is a foreign symlink' }])
  assert.equal(foreign.actions.find((a) => a.op === 'conflict')?.why, 'foreign symlink; remove it by hand')
  assert.equal(readlinkSync(link), 'foreign')
  rmSync(join(target, '.claude/skills/beta'), { recursive: true })
  symlinkSync('/tmp', join(target, '.claude/skills/beta'))
  const through = compileSpells({ ...opts, grimoire: 'core' })
  assert.deepEqual(through.actions.find((a) => a.op === 'conflict'), { op: 'conflict', path: '.claude/skills/beta',
    why: 'directory is a symlink to /tmp; not written through' })
  assert.deepEqual(through.findings, [{ spell: 'beta', code: 'conflict',
    msg: '.claude/skills/beta is a directory symlink; refusing to write .claude/skills/beta/SKILL.md through it' }])

  writeFileSync(lockPath, '{"spells":1}')
  assert.equal(compileSpells({ ...opts, dryRun: true }).findings.find((f) => f.code === 'lock')?.msg,
    '.siso/grimoire-mine.lock.json is not valid JSON; delete it to rebuild')
  const unknown = compileSpells({ ...opts, grimoire: 'nope' })
  assert.deepEqual(unknown, { actions: [], lock: {}, ok: false,
    findings: [{ spell: 'compile', code: 'grimoire', msg: 'no grimoire "nope"; have: core, solo' }] })
  assert.equal(compileSpells({ ...opts, source: makeRoot(), grimoire: 'nope' }).findings[0]?.msg, 'no grimoire "nope"; have: none')
})

test('a symlinked runtime folder is linked from its real path', () => {
  const source = makeRoot(['alpha']), target = mkTmp('siso-target-'), elsewhere = join(mkTmp('siso-real-'), 'a', 'b', 'c')
  mkdirSync(elsewhere, { recursive: true })
  mkdirSync(join(target, '.claude'))
  symlinkSync(elsewhere, join(target, '.claude/skills'))
  assert.equal(compileSpells({ source, target, today: TODAY, targets: ['claude'] }).ok, true)
  assert.equal(readFileSync(join(elsewhere, 'alpha', 'SKILL.md'), 'utf8'), readFileSync(join(source, 'spells/alpha/SPELL.md'), 'utf8'))
})
