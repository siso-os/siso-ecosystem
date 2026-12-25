import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { compileSpells, lockRelFor, validateManifest, verifyCatalog } from '../src/spells.ts'
import { main } from '../bin/siso-spell.ts'
import { mkTmp } from './helpers.ts'
import { ALL_SPELLS, TODAY, copySpells, readJson } from './spells-helpers.ts'

/** Run the CLI and capture stdout lines plus the exit code. */
function cli(argv: string[]): { code: number; out: string } {
  const log = console.log, err = console.error
  const lines: string[] = []
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')) }
  console.error = () => {}
  try { return { code: main(argv), out: lines.join('\n') } } finally { console.log = log; console.error = err }
}
const manifest = (id = 'superintelligence') => readJson(join(ROOT, 'spells', id, 'spell.json'))
const msgs = (m: unknown) => validateManifest(m, (m as { id: string }).id, TODAY).map((f) => f.code)

// ---- schema unification ----
test('tier accepts the canonical set and the Bedrock aliases, refuses anything else', () => {
  for (const tier of ['T0-cantrip', 'T1-ritual', 'T2-high', 'T3-mythic', 'T1-incantation', 'T2-runic']) assert.deepEqual(msgs({ ...manifest(), tier }), [],
    tier)
  assert.ok(msgs({ ...manifest(), tier: 'T9-bogus' }).includes('tier'))
})

test('godQuestionIds accepts GQ, MGQ and PGQ and refuses other prefixes', () => {
  assert.deepEqual(msgs({ ...manifest(), godQuestionIds: ['GQ-023', 'MGQ-B06-001', 'PGQ-R12-004'] }), [])
  assert.ok(msgs({ ...manifest(), godQuestionIds: ['XGQ-001'] }).includes('godQuestionIds'))
  assert.ok(msgs({ ...manifest(), godQuestionIds: ['gq-001'] }).includes('godQuestionIds'))
})

test('mana.promptMaxTokens is optional, positive and independent of maxTokens', () => {
  const base = manifest()
  assert.deepEqual(msgs({ ...base, mana: { ...base['mana'], promptMaxTokens: 650 } }), [])
  assert.equal(base['mana']['maxTokens'] > base['mana']['promptMaxTokens'], true)
  for (const bad of [0, -1, 1.5, '650']) assert.ok(msgs({ ...base, mana: { ...base['mana'], promptMaxTokens: bad } }).includes('mana'), String(bad))
})

// ---- dead steward wire: echo + steward-check ----
test('echo refuses prose-only evidence and steward-check stays asleep; scalar proof wakes it', () => {
  const dir = mkTmp('siso-echo-'), log = join(dir, 'obs.jsonl'), wakes = join(dir, 'wakes.jsonl')
  const base = ['--spell', 'superintelligence', '--kind', 'shortcut', '--evidence', 'a long prose story', '--delta', 'change it', '--log', log]
  assert.equal(cli(['echo', ...base]).code, 1, 'prose only is refused')
  assert.equal(cli(['echo', ...base, '--exit-code', '0']).code, 1, 'exit 0 is not a failure proof')
  assert.equal(existsSync(log), false, 'refused echoes write nothing')
  const probe = () => JSON.parse(cli(['steward-check', 'superintelligence', '--log', log, '--wakes', wakes, '--json']).out)
  assert.equal(probe().wake, false)
  for (const proof of [['--exit-code', '1'], ['--metric-delta', '-3'], ['--trace-sha', 'a'.repeat(64)]]) assert.equal(cli(['echo', ...base, ...proof]).code, 0)
  const rows = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, 3)
  assert.ok(rows.every((r) => r.id === 'superintelligence' && r.severity === 'normal'))
  const woke = probe()
  assert.deepEqual([woke.wake, woke.reason, woke.count, woke.echoes], [true, 'min-echoes', 3, 3])
  assert.equal(cli(['steward-check', 'superintelligence', '--log', log, '--wakes', wakes, '--record-wake', '--json']).code, 0)
  assert.equal(probe().wake, false, 'recorded wake advances the cursor and starts the cooldown')
})

test('a scar echo wakes the steward immediately; bad usage exits 2', () => {
  const dir = mkTmp('siso-echo-'), log = join(dir, 'obs.jsonl')
  assert.equal(cli(['echo', '--spell', 'correct', '--kind', 'scar', '--evidence', 'e', '--delta', 'd', '--correction-sha256', 'b'.repeat(64), '--log', log])
    .code, 0)
  const rep = JSON.parse(cli(['steward-check', 'correct', '--log', log, '--wakes', join(dir, 'w.jsonl'), '--json']).out)
  assert.deepEqual([rep.wake, rep.reason, rep.hasScar], [true, 'scar', true])
  assert.equal(cli(['echo', '--spell', 'correct']).code, 2)
  assert.equal(cli(['echo', '--spell', 'correct', '--kind', 'nope', '--evidence', 'e', '--delta', 'd']).code, 2)
  assert.equal(cli(['steward-check']).code, 2)
})

test('observe also carries scalar proof so its rows reach the steward', () => {
  const log = join(mkTmp('siso-echo-'), 'obs.jsonl')
  assert.equal(cli(['observe', '--spell', 'correct', '--kind', 'scar', '--evidence', 'e', '--delta', 'd', '--exit-code', '2', '--log', log]).code, 0)
  assert.equal(JSON.parse(readFileSync(log, 'utf8')).exitCode, 2)
  assert.equal(JSON.parse(cli(['steward-check', 'correct', '--log', log, '--wakes', `${log}.w`, '--json']).out).wake, true)
})

// ---- multi-repo compiler ----
test('two sources compiled into one target keep separate locks and never remove each other\'s links', () => {
  const a = copySpells(), b = copySpells(), target = mkTmp('siso-multi-')
  assert.notEqual(lockRelFor(a), lockRelFor(b))
  assert.equal(compileSpells({ source: a, target, today: TODAY, grimoire: 'live-core' }).ok, true)
  assert.equal(compileSpells({ source: b, target, today: TODAY, grimoire: 'infra-compute', lockName: 'siso-ui-bank' }).ok, true)
  assert.ok(existsSync(join(target, lockRelFor(a))))
  assert.equal(lockRelFor(b, { lockName: 'siso-ui-bank' }), '.siso/grimoire-siso-ui-bank.lock.json')
  assert.ok(existsSync(join(target, '.siso/grimoire-siso-ui-bank.lock.json')))
  for (const id of ['superintelligence', 'familiar', 'oracle-membrane']) assert.ok(lstatSync(join(target, '.claude/skills', id, 'SKILL.md')).isSymbolicLink(),
    id)
  const res = compileSpells({ source: a, target, today: TODAY, grimoire: 'live-core', check: true })
  assert.equal(res.ok, true, JSON.stringify(res.findings))
})

test('--legacy-lock keeps the single .siso/grimoire.lock.json', () => {
  const target = mkTmp('siso-legacy-')
  assert.equal(cli(['compile', target, '--source', ROOT, '--grimoire', 'live-core', '--legacy-lock', '--today', TODAY]).code, 0)
  assert.ok(existsSync(join(target, '.siso/grimoire.lock.json')))
  assert.equal(readdirSync(join(target, '.siso')).length, 1)
  assert.equal(cli(['compile', target, '--source', ROOT, '--grimoire', 'live-core', '--lock-name', 'My Repo!', '--today', TODAY]).code, 0)
  assert.ok(existsSync(join(target, '.siso/grimoire-my-repo.lock.json')))
})

test('codexHome and gemini targets compile only when asked, with correct relative links', () => {
  const target = mkTmp('siso-home-')
  assert.equal(cli(['compile', target, '--source', ROOT, '--grimoire', 'live-core', '--today', TODAY]).code, 0)
  assert.equal(existsSync(join(target, '.codex')), false)
  assert.equal(existsSync(join(target, '.gemini')), false)
  assert.equal(cli(['compile', target, '--source', ROOT, '--grimoire', 'live-core', '--targets', 'claude,codex,codexHome,gemini', '--today', TODAY]).code, 0)
  for (const dir of ['.codex/skills', '.gemini/config/skills']) {
    const link = join(target, dir, 'superintelligence', 'SKILL.md')
    assert.ok(lstatSync(link).isSymbolicLink(), dir)
    assert.equal(readFileSync(link, 'utf8'), readFileSync(join(ROOT, 'spells/superintelligence/SPELL.md'), 'utf8'))
  }
  assert.equal(cli(['compile', target, '--source', ROOT, '--targets', 'claude,vim', '--today', TODAY]).code, 2)
})

test('an id folder that is already a directory symlink is a clean conflict, never written through', () => {
  const target = mkTmp('siso-dirlink-')
  const real = join(target, '.agents/skills/superintelligence')
  mkdirSync(real, { recursive: true })
  mkdirSync(join(target, '.claude/skills'), { recursive: true })
  symlinkSync('../../.agents/skills/superintelligence', join(target, '.claude/skills/superintelligence'))
  const res = compileSpells({ source: ROOT, target, today: TODAY, grimoire: 'live-core', targets: ['claude'] })
  assert.equal(res.ok, false)
  const hit = res.actions.find((a) => a.op === 'conflict')
  assert.equal(hit?.path, '.claude/skills/superintelligence')
  assert.match(hit?.why ?? '', /directory is a symlink/)
  assert.deepEqual(readdirSync(real), [], 'nothing was written through the symlink')
  assert.equal(readlinkSync(join(target, '.claude/skills/superintelligence')), '../../.agents/skills/superintelligence')
})

// ---- catalog ----
test('all 43 spells and 10 grimoires verify clean and every .ts file stays within 250 lines', () => {
  const rep = verifyCatalog(ROOT, TODAY)
  assert.equal(rep.ok, true, rep.findings.map((f) => `${f.spell}: ${f.msg}`).join('\n'))
  assert.equal(ALL_SPELLS.length, 43)
  for (const id of ['chaos-and-cantrip', 'pantheon-council', 'oracle-membrane']) {
    const m = manifest(id)
    assert.equal(rep.spells.find((s) => s.id === id)?.lines as number <= 85, true, id)
    assert.equal(m['evolution']['recursionDepthLimit'], 0)
  }
  assert.equal(manifest('oracle-membrane')['evolution']['promotionPolicy'], 'human-or-meta-gate')
  assert.equal(manifest('chaos-and-cantrip')['compilesToCantrip'], true)
  assert.equal(manifest('superintelligence')['version'], '2.0.0')
  assert.equal(rep.spells.find((s) => s.id === 'superintelligence')?.lines as number <= 90, true)
  const live = readJson(join(ROOT, 'grimoires/live-core.json'))['spells']
  assert.deepEqual([...live].toSorted(), ['bullshit-detector', 'familiar', 'oracle-membrane', 'siso-poteto-mode', 'spell-evolve', 'superintelligence'])
  for (const id of ALL_SPELLS) {
    const c = manifest(id)['counterspell']
    assert.equal(/^evals\/|packages\//.test(c['machineGate'] + c['falsifierCmd']), false, `${id} keeps no dead evals/ or packages/ path`)
  }
})

test('every .ts under src bin and test is at most 250 lines', () => {
  for (const dir of ['src', 'bin', 'test']) {
    for (const f of readdirSync(join(ROOT, dir)).filter((n) => n.endsWith('.ts'))) {
      const n = readFileSync(join(ROOT, dir, f), 'utf8').replace(/\n$/, '').split('\n').length
      assert.equal(n <= 250, true, `${dir}/${f} has ${n} lines`)
    }
  }
})
