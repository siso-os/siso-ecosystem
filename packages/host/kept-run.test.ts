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
