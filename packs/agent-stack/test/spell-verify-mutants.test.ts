// Every rule of the spell validators and the grimoire catalog, pinned to its exact code and message.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { asBook, loadGrimoires, verifyCatalog } from '../src/spell-grimoire.ts'
import { listSpellIds, loadSpellbook, validateManifest, verifySpell, verifySpells } from '../src/spell-verify.ts'
import { lockRelFor } from '../src/spell-schema.ts'
import { sha256 } from '../src/spells.ts'
import { addGrimoire, addSpell, grimoire, makeRoot, manifestFor, set, spellMd, TODAY, type Manifest } from './spell-fixture.ts'
import { must } from '../src/must.ts'

type M = Manifest
const check = (edit: (m: M) => void, id = 'alpha') => {
  const m = manifestFor('alpha', spellMd('alpha'))
  edit(m)
  return validateManifest(m, id, TODAY).map((f) => `${f.code}: ${f.msg}`)
}
test('a well-formed manifest has no findings', () => {
  assert.deepEqual(check(() => {}), [])
  assert.deepEqual(check(set('tier', 'T1-incantation')), [])
  assert.deepEqual(check(set('godQuestionIds', ['GQ-A-1', 'MGQ-2', 'PGQ-X'])), [])
  assert.deepEqual(check(set('compilesToCantrip', true)), [])
  assert.deepEqual(validateManifest([], 'alpha', TODAY), [{ code: 'manifest', msg: 'spell.json must be a JSON object' }])
})

test('each manifest field is refused with its own message', () => {
  const tiers = 'tier: tier must be one of T0-cantrip | T1-ritual | T2-high | T3-mythic | T1-incantation | T2-runic'
  const inv = 'invocation: invocation.auto and disableModelInvocation must be booleans'
  const trig = 'invocation: invocation.triggers needs 1-12 strings of 2+ chars'
  const peers = 'maxActivePeers: invocation.maxActivePeers must be an integer in 1..7 (anti-shadowing ceiling)'
  const gate = 'counterspell: counterspell.machineGate and falsifierCmd must be non-empty strings'
  const cap = 'evolution: evolution.maxLinesHardCap must be an integer in 20..120'
  const rows: [string, unknown, string[]][] = [
    ['schema', 'x', ['schema: schema must be "siso.spell/1"']],
    ['id', 'Bad Id', ['id: id must be kebab-case, at most 64 chars']],
    ['id', 'a'.repeat(65), ['id: id must be kebab-case, at most 64 chars']],
    ['id', 5, ['id: id must be kebab-case, at most 64 chars']],
    ['id', 'other', ['id: id "other" must equal its folder "alpha"']],
    ['title', 'ab', ['title: title must be 3-96 chars']], ['title', 'a'.repeat(97), ['title: title must be 3-96 chars']],
    ['title', 7, ['title: title must be 3-96 chars']], ['title', 'abc', []], ['title', 'a'.repeat(96), []],
    ['school', 'x', ['school: school must be one of cantrip | divination | evocation | abjuration | transmutation | conjuration | meta-magic']],
    ['tier', 'T9', [tiers]],
    ['version', '1.0', ['version: version must be MAJOR.MINOR.PATCH']], ['version', 1, ['version: version must be MAJOR.MINOR.PATCH']],
    ['version', 'v1.0.0', ['version: version must be MAJOR.MINOR.PATCH']], ['version', '1.0.0-x', ['version: version must be MAJOR.MINOR.PATCH']],
    ['reviewBy', '2027-02-30', ['reviewBy: reviewBy must be a real YYYY-MM-DD date']],
    ['reviewBy', '2027-13-01', ['reviewBy: reviewBy must be a real YYYY-MM-DD date']],
    ['reviewBy', 'x2027-01-01', ['reviewBy: reviewBy must be a real YYYY-MM-DD date']],
    ['reviewBy', 5, ['reviewBy: reviewBy must be a real YYYY-MM-DD date']],
    ['reviewBy', '2026-12-13', ['reviewBy: reviewBy 2026-12-13 expired 1 day(s) before 2026-12-14; re-verify the spell and move the date']],
    ['reviewBy', '2026-12-14', []], ['reviewBy', '2027-03-14', []],
    ['reviewBy', '2027-03-15', ['reviewBy: reviewBy 2027-03-15 is 91 days out; the ceiling is 90']],
    ['invocation', undefined, ['invocation: invocation object required']],
    ['invocation.auto', 'no', [inv]], ['invocation.disableModelInvocation', 0, [inv]],
    ['invocation.triggers', 'demo', [trig]], ['invocation.triggers', [], [trig]], ['invocation.triggers', Array(13).fill('ab'), [trig]],
    ['invocation.triggers', ['a'], [trig]], ['invocation.triggers', [1], [trig]], ['invocation.triggers', Array(12).fill('ab'), []],
    ['invocation.maxActivePeers', 0, [peers]], ['invocation.maxActivePeers', 8, [peers]], ['invocation.maxActivePeers', 1.5, [peers]],
    ['invocation.maxActivePeers', 1, []],
    ['mana', undefined, ['mana: mana object required']],
    ['mana.maxTokens', -1, ['mana: mana.maxTokens must be an integer >= 0']], ['mana.maxTokens', '1', ['mana: mana.maxTokens must be an integer >= 0']],
    ['mana.promptMaxTokens', 0, ['mana: mana.promptMaxTokens must be a positive integer']],
    ['mana.promptMaxTokens', 1.5, ['mana: mana.promptMaxTokens must be a positive integer']], ['mana.promptMaxTokens', 1, []],
    ['mana.targetCastMs', 0, ['mana: mana.targetCastMs must be an integer >= 1']], ['mana.targetCastMs', 1, []],
    ['mana.preferredModelClass', 'x', ['mana: mana.preferredModelClass invalid']], ['mana.preferredModelClass', 'cross-family', []],
    ['reagents', undefined, ['reagents: reagents needs string arrays: binaries, paths, schemas, forbids']],
    ...['binaries', 'paths', 'schemas', 'forbids'].map((k): [string, unknown, string[]] => [`reagents.${k}`, [1],
      ['reagents: reagents needs string arrays: binaries, paths, schemas, forbids']]),
    ['counterspell', undefined, ['counterspell: counterspell object required']],
    ['counterspell.machineGate', '', [gate]], ['counterspell.machineGate', 1, [gate]], ['counterspell.falsifierCmd', '', [gate]],
    ['counterspell.falsifierCmd', 1, [gate]],
    ['counterspell.exitContract', 'x', ['counterspell: counterspell.exitContract must be "0=pass,1=falsified,2=unmeasurable"']],
    ['counterspell.realArtifactTier', 'x', ['counterspell: counterspell.realArtifactTier must be cli | pglite | pg16 | browser | recording']],
    ['ablation', undefined, ['ablation: ablation object required']],
    ['ablation.status', 'x', ['ablation: ablation.status must be untested | passed | disenchanted']],
    ['ablation.receiptPath', 1, ['ablation: ablation.receiptPath must be a string or null']],
    ['ablation.deltaPassRatePp', 'x', ['ablation: ablation.deltaPassRatePp must be a number or null']],
    ['ablation.deltaCostPct', 'x', ['ablation: ablation.deltaCostPct must be a number or null']],
    ['ablation.status', 'passed', ['ablation: ablation.status "passed" needs a receiptPath']], ['ablation.status', 'disenchanted', []],
    ['lineage', undefined, ['lineage: lineage object required']],
    ['lineage.peopleGraphIds', 'x', ['lineage: lineage.peopleGraphIds must be a string array']],
    ['lineage.upstreamRepo', 1, ['lineage: lineage.upstreamRepo must be a string or null']],
    ['lineage.upstreamCommit', 1, ['lineage: lineage.upstreamCommit must be a string or null']],
    ['lineage.upstreamRepo', 'github.com/anthropics/skills',
      ['lineage: lineage.upstreamRepo "github.com/anthropics/skills" is a restricted/unlicensed repo; use clean-room SISO lineage']],
    ['lineage.license', '', ['lineage: lineage.license required']], ['lineage.license', 1, ['lineage: lineage.license required']],
    ['godQuestionIds', 'GQ-1', ['godQuestionIds: godQuestionIds must match (M|P)?GQ-[A-Z0-9-]+']],
    ['godQuestionIds', ['QQ-1'], ['godQuestionIds: godQuestionIds must match (M|P)?GQ-[A-Z0-9-]+']],
    ['evolution', undefined, ['evolution: evolution object required']],
    ['evolution.aftercastSubSpell', 1, ['evolution: evolution.aftercastSubSpell must be a string or null']],
    ['evolution.autoEvolve', 'x', ['evolution: evolution.autoEvolve must be boolean']],
    ['evolution.maxLinesHardCap', 19, [cap]], ['evolution.maxLinesHardCap', 121, [cap]], ['evolution.maxLinesHardCap', 20, []],
    ['evolution.maxLinesHardCap', 120, []], ['evolution.maxLinesHardCap', 20.5, [cap]],
    ['evolution.promotionPolicy', 'x', ['evolution: evolution.promotionPolicy invalid']],
    ['evolution.recursionDepthLimit', 1, ['recursionDepthLimit: evolution.recursionDepthLimit must be exactly 0 (anti-fork-bomb fuse)']],
    ['entrypoint', 'x', ['entrypoint: entrypoint must be a JSON object']],
    ['compilesToCantrip', 'yes', ['compilesToCantrip: compilesToCantrip must be boolean']],
    ['spellSha256', 'A'.repeat(64), ['spellSha256: spellSha256 must be 64 lowercase hex chars']],
    ['spellSha256', 'a'.repeat(63), ['spellSha256: spellSha256 must be 64 lowercase hex chars']],
    ['spellSha256', 1, ['spellSha256: spellSha256 must be 64 lowercase hex chars']],
    ['extra', 1, ['manifest: unknown manifest key "extra"']],
  ]
  for (const [path, value, want] of rows) assert.deepEqual(check(set(path, value)), want, `${path}=${JSON.stringify(value)}`)
  assert.deepEqual(check((m) => { m['ablation']['status'] = 'passed'; m['ablation']['receiptPath'] = 'r.json' }), [])
})

test('SPELL.md text is checked against its manifest', () => {
  const run = (md: string, edit: (m: M) => void = () => {}) => {
    const root = makeRoot([]), m = manifestFor('alpha', md)
    edit(m)
    addSpell(root, 'alpha', md, m)
    return verifySpell(root, 'alpha', TODAY)
  }
  const codes = (md: string, edit?: (m: M) => void) => run(md, edit).findings.map((f) => `${f.code}: ${f.msg}`)
  const base = spellMd('alpha')
  const clean = run(base)
  assert.deepEqual(clean, { id: 'alpha', dir: clean.dir, findings: [], lines: 16, school: 'cantrip', tier: 'T0-cantrip', version: '1.0.0',
    reviewBy: '2027-01-14' })
  assert.deepEqual(codes(spellMd('alpha', '\n'.repeat(120))), ['lines: SPELL.md is 136 lines; the hard ceiling is 120'])
  assert.deepEqual(codes(spellMd('alpha', '\n'.repeat(60))), ['lines: SPELL.md is 76 lines; its evolution.maxLinesHardCap is 65'])
  assert.deepEqual(codes(spellMd('alpha', '\n'.repeat(49))), [])
  assert.deepEqual(codes(spellMd('alpha', '\n'.repeat(50))), ['lines: SPELL.md is 66 lines; its evolution.maxLinesHardCap is 65'])
  assert.deepEqual(codes(spellMd('alpha', '\n'.repeat(104)), (m) => { m['evolution']['maxLinesHardCap'] = 120 }), [])
  assert.deepEqual(codes(base, (m) => { m['spellSha256'] = 'b'.repeat(64) }),
    [`sha256: SPELL.md digest ${sha256(base).slice(0, 12)}… does not match spell.json spellSha256 ${'b'.repeat(12)}…; reseal after a reviewed edit`])
  assert.deepEqual(codes(base.replace('name: alpha', 'name: zed')), ['frontmatter: frontmatter name "zed" must equal "alpha"'])
  assert.deepEqual(codes(base.replace('description: Checks one file.', 'description: ""')), ['frontmatter: frontmatter description required'])
  assert.deepEqual(codes(base.replace('school: cantrip', 'school: evocation')), ['frontmatter: frontmatter school must match spell.json'])
  assert.deepEqual(codes(base.replace('tier: T0-cantrip', 'tier: T1-ritual')), ['frontmatter: frontmatter tier must match spell.json'])
  assert.deepEqual(codes(base.replace('"2027-01-14"', '"2027-01-15"')), ['frontmatter: frontmatter reviewBy must match spell.json'])
  assert.deepEqual(codes(base.replace('disable-model-invocation: false', 'disable-model-invocation: true')),
    ['frontmatter: frontmatter disable-model-invocation must match invocation.disableModelInvocation'])
  const noBlock = ['command-block: SPELL.md needs at least one fenced sh/bash/node/ts command block with an executable line']
  assert.deepEqual(codes(base.replace('```sh', '```text')), noBlock)
  assert.deepEqual(codes(base.replace('node --check a.mjs', '# only a comment')), noBlock)
  assert.deepEqual(codes(base.replace('node --check a.mjs', '   ')), noBlock)
  assert.deepEqual(codes(base.replace('\n```\n', '\n')), [])
  assert.deepEqual(codes(base.replace('```sh', '```BASH')), [])
  assert.deepEqual(codes(base.replaceAll('\n', '\r\n')), [])
  assert.deepEqual(codes(`${base}\nRun it now!\n`), ['slop: prose line 15 contains "!"; state bounds, not enthusiasm'])
  assert.deepEqual(codes(`${base}\nA seamless tool.\n`), ['slop: prose line 15 uses hype word "seamless"'])
  const leak = codes(`${base}\n${['gh', 'p_', 'A'.repeat(36)].join('')}\n`)
  assert.equal(leak.length, 1)
  assert.match(leak[0] ?? '', /^leak: leak scan: \S+\/\S+$/)
})

test('a spell folder that is missing or unreadable says which', () => {
  const root = makeRoot(['alpha'])
  mkdirSync(join(root, 'spells', 'Bad_Name'))
  const bad = verifySpell(root, 'Bad_Name', TODAY)
  assert.deepEqual(bad, { id: 'Bad_Name', dir: join(root, 'spells', 'Bad_Name'), lines: 0, findings: [
    { spell: 'Bad_Name', code: 'id', msg: 'folder "Bad_Name" must be kebab-case' },
    { spell: 'Bad_Name', code: 'missing', msg: 'SPELL.md missing' }, { spell: 'Bad_Name', code: 'missing', msg: 'spell.json missing' }] })
  addSpell(root, 'beta', spellMd('beta'), '{nope')
  const broken = verifySpell(root, 'beta', TODAY)
  assert.equal(broken.lines, 16)
  assert.equal(broken.findings.length, 1)
  assert.equal(broken.findings[0]?.code, 'manifest')
  assert.match(broken.findings[0]?.msg ?? '', /^spell\.json is not valid JSON: ./)
  addSpell(root, 'gamma', spellMd('gamma'), '[1]')
  assert.deepEqual(verifySpell(root, 'gamma', TODAY).findings.map((f) => f.code), ['manifest'])
  writeFileSync(join(root, 'spells', 'note.txt'), 'x')
  assert.deepEqual(listSpellIds(root), ['Bad_Name', 'alpha', 'beta', 'gamma'])
  assert.deepEqual(listSpellIds(join(root, 'nowhere')), [])
  const all = verifySpells(root, TODAY)
  assert.equal(all.ok, false)
  assert.equal(all.root, root)
  assert.equal(all.spells.length, 4)
  assert.equal(verifySpells(makeRoot(), TODAY).ok, true)
})

test('spellbook.json is validated field by field', () => {
  const book = (over: Record<string, unknown> = {}) => ({ schema: 'siso.spellbook/1', id: 'mine', title: 'Mine', maxActive: 7, spells: ['alpha', 'beta'],
    ...over })
  const run = (body: unknown) => {
    const root = makeRoot()
    writeFileSync(join(root, 'spells', 'spellbook.json'), typeof body === 'string' ? body : JSON.stringify(body))
    const r = loadSpellbook(root)
    return { id: r.book.id, msgs: r.findings.map((f) => { assert.equal(f.spell, 'spellbook'); assert.equal(f.code, 'spellbook'); return f.msg }) }
  }
  assert.deepEqual(loadSpellbook(makeRoot()).book, { schema: 'siso.spellbook/1', id: 'default', title: 'Default spellbook', maxActive: 7,
    spells: ['alpha', 'beta'] })
  assert.deepEqual(run(book()), { id: 'mine', msgs: [] })
  assert.match(run('{x').msgs[0] ?? '', /^spellbook\.json is not valid JSON: ./)
  assert.deepEqual(run([1]), { id: 'default', msgs: ['spellbook.json must be an object'] })
  const max = 'maxActive must be an integer in 1..7'
  const rows: [Record<string, unknown>, string[]][] = [
    [{ schema: 'x' }, ['schema must be "siso.spellbook/1"']], [{ id: 'A B' }, ['id must be kebab-case']], [{ id: 1 }, ['id must be kebab-case']],
    [{ title: 'ab' }, ['title required']], [{ title: 3 }, ['title required']], [{ maxActive: 0 }, [max]], [{ maxActive: 8 }, [max]],
    [{ maxActive: 1.5 }, [max]], [{ spells: 'alpha' }, ['spells must be a string array']], [{ extra: 1 }, ['unknown key "extra"']],
  ]
  for (const [over, msgs] of rows) assert.deepEqual(run(book(over)), { id: 'default', msgs }, JSON.stringify(over))
  assert.deepEqual(run(book({ spells: ['alpha', 'alpha', 'beta'] })).msgs, ['spells lists a spell twice'])
  assert.deepEqual(run(book({ spells: ['alpha', 'ghost'] })).msgs,
    ['lists "ghost" but spells/ghost/ does not exist', 'spells/beta/ exists but is not listed; list it or delete it'])
  assert.deepEqual(run(book({ maxActive: 1 })).msgs, ['2 active spells exceeds the ceiling of 1'])
  const withBooks = makeRoot()
  addGrimoire(withBooks, 'core', grimoire('core', ['alpha', 'beta']))
  writeFileSync(join(withBooks, 'spells', 'spellbook.json'), JSON.stringify(book({ spells: ['alpha'] })))
  assert.deepEqual(loadSpellbook(withBooks).findings, [])
})

test('grimoires are checked one by one and against the catalog', () => {
  const root = makeRoot()
  assert.deepEqual(loadGrimoires(root), { grimoires: [], findings: [] })
  assert.equal(verifyCatalog(root, TODAY).ok, true)
  addGrimoire(root, 'core', grimoire('core', ['alpha', 'beta']))
  const good = verifyCatalog(root, TODAY)
  assert.deepEqual(good.grimoires, [{ schema: 'siso.grimoire/1', id: 'core', title: 'Core book', spells: ['alpha', 'beta'] }])
  assert.equal(good.ok, true)
  assert.deepEqual(asBook(must(good.grimoires[0], 'good.grimoires[0]')), { schema: 'siso.spellbook/1', id: 'core', title: 'Core book', maxActive: 7,
    spells: ['alpha', 'beta'] })

  const msgs = (body: unknown) => {
    const r = makeRoot()
    addGrimoire(r, 'core', body)
    const g = loadGrimoires(r)
    for (const f of g.findings) assert.deepEqual([f.spell, f.code], ['grimoire:core', 'grimoire'])
    return { n: g.grimoires.length, msgs: g.findings.map((f) => f.msg) }
  }
  assert.match(msgs('{x').msgs[0] ?? '', /^core\.json is not valid JSON: ./)
  assert.deepEqual(msgs([1]), { n: 0, msgs: ['core.json must be a JSON object'] })
  const base = grimoire('core', ['alpha'])
  assert.deepEqual(msgs({ ...base, schema: 'x' }).msgs, ['schema must be "siso.grimoire/1"'])
  assert.deepEqual(msgs({ ...base, id: 'A B' }).msgs, ['id must be kebab-case'])
  assert.deepEqual(msgs({ ...base, id: 3 }).msgs, ['id must be kebab-case'])
  assert.deepEqual(msgs({ ...base, id: 'other' }).msgs, ['id "other" must equal its file name "core"'])
  assert.deepEqual(msgs({ ...base, title: 'ab' }).msgs, ['title required'])
  assert.deepEqual(msgs({ ...base, title: 9 }).msgs, ['title required'])
  assert.deepEqual(msgs({ ...base, extra: 1 }).msgs, ['unknown key "extra"'])
  assert.deepEqual(msgs({ ...base, spells: 'alpha' }), { n: 0, msgs: ['spells must be a string array'] })
  assert.deepEqual(msgs({ ...base, spells: [] }).msgs, ['0 spells; a grimoire holds 1..7 (anti-shadowing ceiling)'])
  assert.deepEqual(msgs({ ...base, spells: Array(8).fill('alpha') }).msgs,
    ['8 spells; a grimoire holds 1..7 (anti-shadowing ceiling)', 'spells lists a spell twice'])
  assert.deepEqual(msgs({ ...base, spells: ['ghost'] }).msgs, ['lists "ghost" but spells/ghost/ does not exist'])

  const orphan = makeRoot()
  addGrimoire(orphan, 'core', grimoire('core', ['alpha']))
  writeFileSync(join(orphan, 'grimoires', 'readme.txt'), 'x')
  assert.deepEqual(verifyCatalog(orphan, TODAY).findings,
    [{ spell: 'beta', code: 'orphan', msg: 'spells/beta/ belongs to no grimoire; add it to one or delete it' }])
  rmSync(join(orphan, 'grimoires', 'core.json'))
  assert.deepEqual(verifyCatalog(orphan, TODAY).findings.map((f) => `${f.spell} ${f.code} ${f.msg}`), [
    'grimoires grimoire grimoires/ holds no grimoire',
    'alpha orphan spells/alpha/ belongs to no grimoire; add it to one or delete it',
    'beta orphan spells/beta/ belongs to no grimoire; add it to one or delete it'])
})

test('lock paths use the normalized source folder name', () => {
  assert.equal(lockRelFor('packs/Agent Stack'), '.siso/grimoire-agent-stack.lock.json')
})
