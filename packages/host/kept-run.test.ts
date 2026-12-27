// kept-run: each test keeps an answer, changes one thing that the program would have seen, and asks again.
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { makeTmp, put } from '../../test-support/harness.ts'
import { type Asked, keptRun, upwards } from './kept-run.ts'

const said = { status: 1, stdout: 'a.yml:3:1: a finding', stderr: '' }
function setUp(t: TestContext): { dir: string; ask: Asked; tool: string } {
  const dir = makeTmp(t, 'kept-run'), repo = join(dir, 'repo'), tool = join(dir, 'lib/node_modules/@made/checker')
  put(dir, { 'repo/rules/a.yml': 'one\n', 'repo/rules/deep/b.yml': 'two\n', 'lib/node_modules/@made/checker/package.json': '{"name":"checker"}',
    'lib/node_modules/@made/checker/bin.js': '#!/usr/bin/env node\n', 'lib/node_modules/@made/checker/node_modules/part/index.js': 'x\n' })
  chmodSync(join(tool, 'bin.js'), 0o755)
  const env = { PATH: process.env['PATH'], HOME: dir, SISO_LIVE: '1' }
  return { dir, tool, ask: { bin: join(tool, 'bin.js'), args: ['check'], cwd: repo, env, hears: /^CHECKER_/, starts: ['helper'],
    reads: [join(repo, 'rules'), join(repo, '.checker.toml')] } }
}

test('the same question gets the same answer, in another folder too', (t) => {
  const { dir, ask } = setUp(t)
  assert.equal(keptRun(ask).said, null)
  assert.equal(keptRun(ask).keep(said), true)
  assert.deepEqual(keptRun(ask).said, said)
  renameSync(join(dir, 'repo'), join(dir, 'elsewhere'))
  assert.deepEqual(keptRun({ ...ask, cwd: join(dir, 'elsewhere'), reads: ask.reads.map((p) => p.replace('/repo/', '/elsewhere/')) }).said, said)
})

const changes: Readonly<Record<string, (dir: string, tool: string, ask: Asked) => Partial<Asked>>> = {
  'a file it reads': (dir) => { writeFileSync(join(dir, 'repo/rules/deep/b.yml'), 'owt\n'); return {} },
  'a file it reads, its size and its time as before': (dir) => {
    const f = join(dir, 'repo/rules/a.yml')
    writeFileSync(f, 'eno\n')
    utimesSync(f, new Date(0), new Date(0))
    return {}
  },
  'a new file in a folder it reads': (dir) => { writeFileSync(join(dir, 'repo/rules/c.yml'), ''); return {} },
  'a file renamed': (dir) => { renameSync(join(dir, 'repo/rules/a.yml'), join(dir, 'repo/rules/z.yml')); return {} },
  'a file gone': (dir) => { rmSync(join(dir, 'repo/rules/a.yml')); return {} },
  'settings that were not there': (dir) => { writeFileSync(join(dir, 'repo/.checker.toml'), ''); return {} },
  'the program itself': (_, tool) => { appendFileSync(join(tool, 'bin.js'), '\n'); return {} },
  'a part of the program': (_, tool) => { appendFileSync(join(tool, 'node_modules/part/index.js'), '\n'); return {} },
  'a part of the program, its size as before': (_, tool) => { writeFileSync(join(tool, 'node_modules/part/index.js'), 'y\n'); return {} },
  'its words': () => ({ args: ['check', '--weak'] }),
  'a name it listens to': (_dir, _tool, ask) => ({ env: { ...ask.env, CHECKER_LEVEL: 'low' } }),
  'a program it starts appears': (dir, _tool, ask) => {
    mkdirSync(join(dir, 'bin'))
    symlinkSync(process.execPath, join(dir, 'bin/helper'))
    return { env: { ...ask.env, PATH: `${join(dir, 'bin')}:${ask.env['PATH'] ?? ''}` } }
  },
}
for (const [what, change] of Object.entries(changes)) test(`PLANTED: ${what}: it is asked again`, (t) => {
  const { dir, tool, ask } = setUp(t)
  assert.equal(keptRun(ask).keep(said), true)
  assert.equal(keptRun({ ...ask, ...change(dir, tool, ask) }).said, null)
})

test('PLANTED: a file that changed while the program ran: that answer is not kept', (t) => {
  const { dir, ask } = setUp(t), kept = keptRun(ask)
  writeFileSync(join(dir, 'repo/rules/a.yml'), 'three\n')
  assert.equal(kept.keep(said), false)
})

test('no key, no memory: a loose script, a folder behind a link, a helper that is a script, a program that is not there', (t) => {
  const { dir, ask } = setUp(t), loose = join(dir, 'shim')
  writeFileSync(loose, '#!/bin/sh\n')
  chmodSync(loose, 0o755)
  assert.equal(keptRun({ ...ask, bin: loose }).keep(said), false)
  assert.equal(keptRun({ ...ask, bin: null }).keep(said), false)
  assert.equal(keptRun({ ...ask, starts: ['shim'], env: { ...ask.env, PATH: `${dir}:${ask.env['PATH'] ?? ''}` } }).keep(said), false)
  writeFileSync(join(dir, 'package.json'), '{}')
  assert.equal(keptRun({ ...ask, bin: loose }).keep(said), false, 'a folder with a package.json is no package')
  symlinkSync(join(dir, 'nowhere'), join(dir, 'repo/rules/dangling'))
  assert.equal(keptRun(ask).keep(said), true, 'a link that leads nowhere is a file that is not there')
  symlinkSync(dir, join(dir, 'repo/rules/link'))
  assert.equal(keptRun(ask).keep(said), false)
})

test('not kept: an answer without an end, one that names the folder; not asked: inside a test, or when told so', (t) => {
  const { ask } = setUp(t)
  assert.equal(keptRun(ask).keep({ ...said, status: null }), false)
  assert.equal(keptRun(ask).keep({ ...said, stderr: `in ${ask.cwd}/rules` }), false)
  assert.equal(keptRun(ask).keep(said), true)
  for (const off of [{ SISO_GATES_NO_CACHE: '1' }, { SISO_DOCTOR_NO_CACHE: '1' }, { SISO_LIVE: undefined, NODE_TEST_CONTEXT: 'child' }]) {
    assert.equal(keptRun({ ...ask, env: { ...ask.env, ...off } }).said, null)
  }
  assert.deepEqual(keptRun(ask).said, said)
})

test('a kept answer that cannot be read is no answer; an old one goes', (t) => {
  const { dir, ask } = setUp(t), store = join(dir, '.cache/siso/kept-runs')
  assert.equal(keptRun({ ...ask, env: { ...ask.env, XDG_CACHE_HOME: join(dir, 'repo/rules/a.yml') } }).keep(said), false, 'nowhere to write')
  assert.equal(keptRun({ ...ask, args: ['other'] }).keep(said), true)
  put(store, { 'old.json': '{}' })
  utimesSync(join(store, 'old.json'), new Date(0), new Date(0))
  assert.equal(keptRun(ask).keep(said), true)
  const names = readdirSync(store)
  assert.deepEqual([names.length, names.includes('old.json')], [2, false])
  for (const n of names) writeFileSync(join(store, n), readFileSync(join(store, n), 'utf8').slice(0, 20))
  assert.equal(keptRun(ask).said, null)
})

test('settings are looked for in the folder and in all above it', () => {
  assert.deepEqual(upwards('/a/b', ['x']), ['/a/b/x', '/a/x', '/x'])
})

test('absent strict-ancestor probes hit cache across ephemeral checkout dirs at different depths', (t) => {
  const { dir, tool, ask } = setUp(t)
  const prA = join(dir, 'pr-a/work/tree'), prB = join(dir, 'deep/nested/pr-b/work/tree')
  const home = join(dir, 'home')
  put(dir, {
    'pr-a/work/tree/rules/a.yml': 'one\n',
    'deep/nested/pr-b/work/tree/rules/a.yml': 'one\n',
    'home/.keep': '',
  })
  const makeAsk = (cwd: string, extraReads: readonly string[] = []): Asked => ({
    ...ask, cwd, env: { ...ask.env, HOME: home },
    reads: [...upwards(cwd, ['.squawk.toml', '.shellcheckrc']), ...extraReads, join(cwd, 'rules')],
  })
  let runs = 0
  const runOnce = (q: Asked) => {
    const k = keptRun(q)
    if (k.said !== null) return k.said
    runs += 1
    assert.equal(k.keep(said), true)
    return said
  }
  assert.deepEqual(runOnce(makeAsk(prA)), said)
  assert.deepEqual(runOnce(makeAsk(prB)), said)
  assert.equal(runs, 1, 'identical checkout at a different depth and path must hit cache')
  // Overlapping upwards(parent, ...) with absent files also deduplicates cleanly to the same key.
  assert.deepEqual(runOnce(makeAsk(prB, upwards(join(prB, '..'), ['.shellcheckrc']))), said)
  assert.equal(runs, 1, 'duplicate absent ancestor probes must keep the same key')
  // Tool key stays independent of checkout directory basename when bin is unchanged.
  assert.equal(keptRun({ ...makeAsk(prA), bin: join(tool, 'bin.js') }).said !== null, true)
})

test('PLANTED: real file, directory, or dangling symlink at a strict ancestor fails closed and invalidates cache', (t) => {
  const { dir, ask } = setUp(t)
  const prA = join(dir, 'pr-a/work/tree'), prB = join(dir, 'pr-b/work/tree')
  put(dir, { 'pr-a/work/tree/rules/a.yml': 'one\n', 'pr-b/work/tree/rules/a.yml': 'one\n' })
  const makeAsk = (cwd: string): Asked => ({
    ...ask, cwd, reads: [...upwards(cwd, ['.squawk.toml', '.shellcheckrc']), join(cwd, 'rules')],
  })
  assert.equal(keptRun(makeAsk(prA)).keep(said), true)
  assert.deepEqual(keptRun(makeAsk(prB)).said, said)

  // Real file in strict ancestor invalidates immediately.
  const ancFile = join(dir, 'pr-b/work/.squawk.toml')
  writeFileSync(ancFile, 'max_rows = 1\n')
  assert.equal(keptRun(makeAsk(prB)).said, null, 'real file in strict ancestor must miss cache')
  rmSync(ancFile)
  assert.deepEqual(keptRun(makeAsk(prB)).said, said)

  // Real file directly inside cwd invalidates immediately.
  const ownFile = join(prB, '.squawk.toml')
  writeFileSync(ownFile, 'max_rows = 1\n')
  assert.equal(keptRun(makeAsk(prB)).said, null, 'real file in cwd must miss cache')
  rmSync(ownFile)
  assert.deepEqual(keptRun(makeAsk(prB)).said, said)

  // Dangling symlink in strict ancestor must NOT be treated as absent.
  symlinkSync(join(dir, 'nowhere'), ancFile)
  assert.equal(keptRun(makeAsk(prB)).said, null, 'dangling symlink in strict ancestor must miss cache')
  rmSync(ancFile)
  assert.deepEqual(keptRun(makeAsk(prB)).said, said)

  // Directory at strict ancestor invalidates immediately.
  put(dir, { 'pr-b/work/.squawk.toml/nested.toml': 'x = 1\n' })
  assert.equal(keptRun(makeAsk(prB)).said, null, 'directory in strict ancestor must miss cache')
  rmSync(ancFile, { recursive: true })
  assert.deepEqual(keptRun(makeAsk(prB)).said, said)

  // Creating a strict-ancestor file while the program ran prevents keeping the stale answer.
  const pending = keptRun(makeAsk(prB))
  // Re-test with a fresh key (different arg) where cache is empty.
  const fresh = keptRun({ ...makeAsk(prB), args: ['check', '--strict'] })
  assert.equal(fresh.said, null)
  writeFileSync(ancFile, 'late = true\n')
  assert.equal(fresh.keep(said), false, 'ancestor config appearing mid-run must abort keep')
  rmSync(ancFile)
  assert.deepEqual(pending.said, said)

  // Existing strict-ancestor file keeps its full path and bytes in the key across checkouts.
  const ancA = join(dir, 'pr-a/work/.squawk.toml')
  writeFileSync(ancA, 'same = true\n')
  writeFileSync(ancFile, 'same = true\n')
  assert.equal(keptRun(makeAsk(prA)).keep(said), true)
  assert.equal(keptRun(makeAsk(prB)).said, null, 'existing ancestor config keeps its real path in the key')
  assert.deepEqual(keptRun(makeAsk(prA)).said, said)
  writeFileSync(ancA, 'same = false\n')
  assert.equal(keptRun(makeAsk(prA)).said, null, 'editing existing ancestor config invalidates cache')
  rmSync(ancA)
  rmSync(ancFile)

  // Non-ancestor absent paths keep their literal path and do not falsely coalesce.
  const otherA = join(dir, 'other-a/.config/shellcheckrc'), otherB = join(dir, 'other-b/.config/shellcheckrc')
  assert.equal(keptRun({ ...makeAsk(prA), reads: [...makeAsk(prA).reads, otherA] }).keep(said), true)
  assert.equal(keptRun({ ...makeAsk(prA), reads: [...makeAsk(prA).reads, otherB] }).said, null,
    'non-ancestor absent paths must not coalesce')
})
