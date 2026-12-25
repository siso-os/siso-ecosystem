// siso-spell: exact output, exit codes and files for every command.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { main } from '../bin/siso-spell.ts'
import { sha256 } from '../src/spells.ts'
import { capture } from './forge-capture.ts'
import { mkTmp } from './helpers.ts'
import { addGrimoire, addSpell, grimoire, makeRoot, spellMd, TODAY } from './spell-fixture.ts'

const A64 = 'a'.repeat(64)
const run = (...argv: string[]) => capture(() => main(argv))
const lines = (s: string) => s.split('\n').filter(Boolean)

test('siso-spell: usage and argument errors', () => {
  const help = run('list', '--help')
  assert.equal(help.code, 0)
  assert.equal(help.err, '')
  assert.equal(sha256(help.out), '0c92ad24813fe95ae9dcce221684d2029287e484e1043f96824f29cc02715e75')
  assert.deepEqual(run(), { code: 2, out: '', err: help.out })
  assert.deepEqual(run('-h'), { code: 2, out: '', err: help.out })
  assert.deepEqual(run('list', '-h'), { code: 0, out: help.out, err: '' })
  const usage = { code: 2, out: '', err: help.out }
  assert.deepEqual(run('list', '--nope'), { code: 2, out: '', err: `unknown argument: --nope\n${help.out}` })
  assert.deepEqual(run('list', '--source'), { code: 2, out: '', err: `--source needs a value\n${help.out}` })
  assert.deepEqual(run('list', '--today', 'x2026-01-01'), { code: 2, out: '', err: '--today must be YYYY-MM-DD\n' })
  assert.deepEqual(run('list', '--today', '2026-01-012'), { code: 2, out: '', err: '--today must be YYYY-MM-DD\n' })
  for (const argv of [['list', 'x'], ['grimoires', 'x'], ['verify', 'a', 'b'], ['inspect'], ['inspect', 'a', 'b'], ['observe'], ['echo'],
    ['observe', 'x', '--spell', 's', '--kind', 'scar', '--evidence', 'e', '--delta', 'd'],
    ['echo', 'x', '--spell', 's', '--kind', 'scar', '--evidence', 'e', '--delta', 'd'],
    ['steward-check'], ['steward-check', 'a', 'b'], ['coalesce', 'x'], ['seal'], ['seal', 'a', 'b']]) assert.deepEqual(run(...argv), usage, argv.join(' '))
  for (const cmd of ['observe', 'echo']) {
    const all = ['--spell', 's', '--kind', 'scar', '--evidence', 'e', '--delta', 'd']
    for (let i = 0; i < all.length; i += 2) assert.deepEqual(run(cmd, ...all.slice(0, i), ...all.slice(i + 2)), usage, `${cmd} without ${all[i]}`)
  }
  assert.deepEqual(run('frob'), { code: 2, out: '', err: `unknown command: frob\n${help.out}` })
})

test('siso-spell: list, grimoires, inspect, seal', () => {
  const root = makeRoot()
  addGrimoire(root, 'core', grimoire('core', ['alpha', 'beta']))
  const list = run('list', '--source', root, '--today', TODAY)
  assert.equal(list.code, 0)
  const row = (id: string) => `${id.padEnd(24)} ${'cantrip'.padEnd(14)} ${'T0-cantrip'.padEnd(10)} v1.0.0  16 lines`
  assert.equal(list.out, `${row('alpha')}\n${row('beta')}\n`)
  const expired = run('list', '--source', root, '--today', '2027-01-15')
  assert.equal(expired.out, `${row('alpha')}  1 finding(s)\n${row('beta')}  1 finding(s)\n`)
  addSpell(root, 'gamma', spellMd('gamma'), '{}')
  const gamma = JSON.parse(run('inspect', 'gamma', '--source', root, '--today', TODAY).out)['_verify'].findings.length
  assert.equal(lines(run('list', '--source', root, '--today', TODAY).out)[2],
    `${'gamma'.padEnd(24)} ${'?'.padEnd(14)} ${'?'.padEnd(10)} v?  16 lines  ${gamma} finding(s)`)
  rmSync(join(root, 'spells', 'gamma'), { recursive: true })
  assert.deepEqual(run('grimoires', '--source', root), { code: 0, out: `${'core'.padEnd(24)} 2/7  alpha beta\n`, err: '' })

  const ok = run('inspect', 'alpha', '--source', root, '--today', TODAY)
  assert.equal(ok.code, 0)
  const shown = JSON.parse(ok.out)
  assert.deepEqual(shown['_verify'], { lines: 16, findings: [] })
  assert.equal(shown.id, 'alpha')
  assert.equal(ok.out, `${JSON.stringify(shown, null, 2)}\n`)
  assert.equal(run('inspect', 'alpha', '--source', root, '--today', '2020-01-01').code, 1)
  assert.deepEqual(run('inspect', 'ghost', '--source', root), { code: 2, out: '', err: `no spell "ghost" under ${root}/spells\n` })

  const md = `${spellMd('alpha')}\nedited\n`
  writeFileSync(join(root, 'spells', 'alpha', 'SPELL.md'), md)
  assert.deepEqual(run('seal', 'alpha', '--source', root), { code: 0, out: `sealed alpha ${sha256(md)} (18 lines)\n`, err: '' })
  const sealed = readFileSync(join(root, 'spells', 'alpha', 'spell.json'), 'utf8')
  assert.equal(JSON.parse(sealed).spellSha256, sha256(md))
  assert.equal(sealed, `${JSON.stringify(JSON.parse(sealed), null, 2)}\n`)
  const none = { code: 2, out: '', err: `no spell "ghost" under ${root}/spells\n` }
  assert.deepEqual(run('seal', 'ghost', '--source', root), none)
  mkdirSync(join(root, 'spells', 'half'))
  writeFileSync(join(root, 'spells', 'half', 'SPELL.md'), 'x')
  assert.equal(run('seal', 'half', '--source', root).code, 2)
  rmSync(join(root, 'spells', 'half', 'SPELL.md'))
  writeFileSync(join(root, 'spells', 'half', 'spell.json'), '{}')
  assert.equal(run('seal', 'half', '--source', root).code, 2)
  writeFileSync(join(root, 'spells', 'half', 'SPELL.md'), 'x')
  writeFileSync(join(root, 'spells', 'half', 'spell.json'), '[]')
  assert.deepEqual(run('seal', 'half', '--source', root), { code: 1, out: '', err: 'spell.json for "half" must be a JSON object\n' })
})

test('siso-spell verify: clean, failing and self-test reports', () => {
  const root = makeRoot()
  addGrimoire(root, 'core', grimoire('core', ['alpha', 'beta']))
  assert.deepEqual(run('verify', root, '--today', TODAY), { code: 0, err: '',
    out: 'ok   alpha (16 lines)\nok   beta (16 lines)\nverify: 2 spell(s) and 1 grimoire(s) clean\n' })
  const json = run('verify', root, '--today', TODAY, '--json')
  assert.equal(json.code, 0)
  const clean = { ok: true, grimoires: [{ id: 'core', spells: 2 }], spells: [{ id: 'alpha', lines: 16, findings: [] },
    { id: 'beta', lines: 16, findings: [] }], findings: [] }
  assert.equal(json.out, `${JSON.stringify(clean, null, 2)}\n`)
  const self = run('verify', root, '--today', TODAY, '--self-test')
  assert.equal(self.code, 0, self.err)
  assert.match(lines(self.out)[0] ?? '', /^self-test: ok \(\d+ fixtures, planted defects caught in [\d.]+ ms\)$/)
  const selfJson = JSON.parse(run('verify', root, '--today', TODAY, '--self-test', '--json').out)
  assert.equal(selfJson.selfTest.scannedCount, 2)
  assert.equal(selfJson.selfTest.ok, true)

  rmSync(join(root, 'spells', 'beta', 'SPELL.md'))
  const bad = run('verify', root, '--today', TODAY)
  assert.equal(bad.code, 1)
  assert.equal(bad.out, 'ok   alpha (16 lines)\nFAIL beta (0 lines)\nverify: 1 finding(s)\n')
  assert.equal(bad.err, 'FAIL beta [missing] SPELL.md missing\n')
  assert.equal(run('verify', root, '--today', TODAY, '--json').code, 1)

  const empty = makeRoot([])
  const none = run('verify', empty, '--today', TODAY, '--self-test')
  assert.equal(none.code, 2)
  assert.equal(none.err, `FAIL verify: scannedCount == 0 under ${empty}/spells\n`)
  assert.equal(lines(none.out).at(-1), 'verify: 0 finding(s)')
  const noneJson = run('verify', empty, '--today', TODAY, '--self-test', '--json')
  assert.equal(noneJson.code, 2)
  assert.equal(JSON.parse(noneJson.out).ok, false)
  assert.equal(run('verify', empty, '--today', TODAY).code, 0)
  const nowhere = mkTmp('siso-none-')
  assert.deepEqual(run('verify', nowhere), { code: 2, out: '', err: `no spells/ directory under ${nowhere}\n` })
})

test('siso-spell compile: argument errors and the printed actions', () => {
  const source = makeRoot(['alpha']), target = mkTmp('siso-target-')
  const usageTail = run('list', '--help').out
  const need = { code: 2, out: '', err: `compile needs <target> and --source <root>\n${usageTail}` }
  assert.deepEqual(run('compile', '--source', source), need)
  assert.deepEqual(run('compile', target), need)
  assert.deepEqual(run('compile', target, 'x', '--source', source), need)
  const targets = { code: 2, out: '', err: '--targets must be a list of: claude, codex, codexHome, gemini\n' }
  assert.deepEqual(run('compile', target, '--source', source, '--targets', 'claude,nope'), targets)
  assert.deepEqual(run('compile', target, '--source', source, '--targets', ','), targets)
  assert.deepEqual(run('compile', target, '--source', source, '--dry-run', '--check'), { code: 2, out: '', err: '--dry-run and --check are exclusive\n' })
  const nowhere = mkTmp('siso-none-')
  assert.deepEqual(run('compile', target, '--source', nowhere), { code: 2, out: '', err: `no spells/ directory under ${nowhere}\n` })

  const lockRel = '.siso/grimoire-mine.lock.json'
  const base = ['compile', target, '--source', source, '--today', TODAY, '--lock-name', 'mine', '--targets', 'claude']
  const link = '.claude/skills/alpha/SKILL.md'
  const dry = run(...base, '--dry-run')
  assert.equal(dry.code, 0, dry.err)
  assert.match(lines(dry.out)[0] ?? '', new RegExp(`^link {5}${link.replaceAll('.', '\\.')} \\(-> \\S+SPELL\\.md\\)$`))
  assert.deepEqual(lines(dry.out).slice(1), [`lock     ${lockRel} (missing)`, 'compile: dry run clean'])
  assert.equal(existsSync(join(target, '.claude')), false)
  const check = run(...base, '--check')
  assert.equal(check.code, 1)
  assert.deepEqual(lines(check.out), [`drift    ${link} (missing)`, `drift    ${lockRel} (missing)`, 'compile: 2 finding(s)'])
  assert.deepEqual(lines(check.err), [`FAIL compile [drift] ${link}: missing`, `FAIL compile [drift] ${lockRel}: missing`])
  assert.equal(lines(run(...base).out).at(-1), 'compile: done')
  assert.deepEqual(run(...base, '--check'), { code: 0, err: '', out: `keep     ${link}\nkeep     ${lockRel}\ncompile: no drift\n` })
  assert.deepEqual(lines(run('compile', target, '--source', source, '--today', TODAY, '--legacy-lock').out).at(-2),
    'lock     .siso/grimoire.lock.json (missing)')
  assert.equal(existsSync(join(target, '.agents/skills/alpha/SKILL.md')), true)
})

test('siso-spell observe, echo, steward-check and coalesce', () => {
  const dir = mkTmp('siso-ledger-'), log = join(dir, 'o.jsonl'), wakes = join(dir, 'w.jsonl')
  const base = ['--spell', 's', '--evidence', 'e', '--delta', 'd', '--log', log]
  const obs = run('observe', ...base, '--kind', 'reagent', '--trace-sha', A64, '--exit-code', '3', '--correction-sha256', A64, '--metric-delta', '2')
  assert.equal(obs.code, 0, obs.err)
  assert.equal(JSON.parse(obs.out).trace_sha, A64)
  assert.equal(JSON.parse(run('observe', ...base, '--kind', 'reagent', '--exit-code', '3').out).exitCode, 3)
  assert.equal(JSON.parse(run('observe', ...base, '--kind', 'reagent', '--correction-sha256', A64).out).correctionSha256, A64)
  assert.equal(JSON.parse(run('observe', ...base, '--kind', 'reagent', '--metric-delta', '2').out).metricDelta, 2)
  assert.deepEqual(run('observe', ...base, '--kind', 'x'),
    { code: 1, out: '', err: 'FAIL kind must be one of scar | shortcut | reagent | compression | cross-realm\n' })
  assert.deepEqual(run('echo', ...base, '--kind', 'x'),
    { code: 2, out: '', err: '--kind must be one of scar | shortcut | reagent | compression | cross-realm\n' })
  assert.deepEqual(run('echo', ...base, '--kind', 'scar'), { code: 1, out: '', err: 'FAIL echo needs a scalar proof: --trace-sha <64 hex>, --exit-code 1..255, '
    + '--correction-sha256 <64 hex> or non-zero --metric-delta; prose alone is dropped by the steward\n' })
  for (const [flag, value, key] of [['--trace-sha', A64, 'trace_sha'], ['--exit-code', '4', 'exitCode'], ['--correction-sha256', A64, 'correctionSha256'],
    ['--metric-delta', '-1', 'metricDelta']] as const) {
    const echo = run('echo', ...base, '--kind', 'scar', flag, value)
    assert.equal(echo.code, 0, echo.err)
    const row = JSON.parse(echo.out)
    assert.deepEqual([row.id, row.severity, String(row[key])], ['s', 'scar', value])
  }
  assert.equal(JSON.parse(run('echo', ...base, '--kind', 'reagent', '--exit-code', '4').out).severity, 'normal')
  const bad = run('echo', '--spell', 'A', '--kind', 'scar', '--evidence', 'e', '--delta', 'd', '--log', log, '--exit-code', '1')
  assert.deepEqual(bad, { code: 1, out: '', err: 'FAIL spell id "A" must be kebab-case\n' })

  const total = lines(readFileSync(log, 'utf8')).filter((l) => /"(trace_sha|exitCode|correctionSha256|metricDelta)"/.test(l)).length
  const steward = (...extra: string[]) => run('steward-check', 's', '--log', log, '--wakes', wakes, ...extra)
  assert.deepEqual(steward(), { code: 0, err: '', out: `WAKE s reason=scar fresh=${total} total=${total} scar\n` })
  assert.equal(existsSync(wakes), false)
  assert.deepEqual(JSON.parse(steward('--json', '--record-wake').out),
    { id: 's', echoes: total, hasScar: true, wake: true, conserved: true, reason: 'scar', count: total })
  assert.deepEqual(steward(), { code: 0, err: '', out: `sleep s reason=too-few fresh=0 total=${total}\n` })

  const co = join(dir, 'c.jsonl')
  assert.deepEqual(run('coalesce', '--log', co), { code: 0, out: 'no pending observations\n', err: '' })
  writeFileSync(co, '{"spellId":"s","kind":"scar"}\n{"spellId":"s","kind":"reagent"}\n')
  assert.deepEqual(run('coalesce', '--log', co), { code: 0, out: `${'s'.padEnd(24)} 2 pending  scar=1 reagent=1\n`, err: '' })
  const json = run('coalesce', '--log', co, '--json')
  assert.equal(json.out, `${JSON.stringify(JSON.parse(json.out), null, 2)}\n`)
  assert.equal(JSON.parse(json.out).batches[0].count, 2)
  writeFileSync(co, 'nope\n')
  assert.deepEqual(run('coalesce', '--log', co), { code: 1, out: 'no pending observations\n', err: 'skipped 1 unreadable line(s)\n' })
})
