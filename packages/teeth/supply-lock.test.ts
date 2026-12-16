import assert from 'node:assert/strict'
import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put } from '../../test-support/support.ts'
import { digests, drift, main, platformKey, readLock } from './supply-lock.ts'

const TOOLS = [{ name: 'lint', repo: ['node_modules/lint/bin/lint', 'node_modules/@lint/*/lint'] },
  { name: 'sys', system: 'systool' }]

test('digests cover the shim and every platform binary; a system tool is named by PATH, never its directory', (t) => {
  const repo = makeTmp(t, 'supply')
  put(repo, { 'node_modules/lint/bin/lint': 'shim', 'node_modules/@lint/linux-a/lint': 'native-a',
    'node_modules/@lint/linux-b/lint': 'native-b',
    'bin/systool': 'system tool' })
  chmodSync(join(repo, 'bin/systool'), 0o755)
  const d = digests(repo, TOOLS, join(repo, 'bin'))
  const want = ['node_modules/lint/bin/lint', 'node_modules/@lint/linux-a/lint', 'node_modules/@lint/linux-b/lint']
  assert.deepEqual(Object.keys(d['lint'] ?? {}), want)
  assert.deepEqual(Object.keys(d['sys'] ?? {}), ['PATH:systool'])
  assert.ok(!JSON.stringify(d).includes(repo), 'no host path is recorded')
  assert.deepEqual(drift(d, digests(repo, TOOLS, join(repo, 'bin'))), [])
})

test('a tampered, missing or unlocked binary is drift; --strict turns drift red, advisory stays 0', (t) => {
  const repo = makeTmp(t, 'supply-tamper')
  put(repo, { 'node_modules/oxlint/bin/oxlint': 'shim', 'node_modules/@oxlint/binding-x/oxlint.node': 'native' })
  assert.equal(main(['record', '--repo', repo]), 0)
  const lock = readLock(join(repo, 'supply-lock.json'))
  assert.ok(lock[platformKey()]?.['oxlint'], 'this platform is recorded')
  assert.equal(main(['check', '--repo', repo, '--strict']), 0)
  put(repo, { 'node_modules/@oxlint/binding-x/oxlint.node': 'native, swapped after install' })
  const lines = drift(lock[platformKey()], digests(repo))
  assert.equal(lines.length, 1)
  assert.match(lines[0] ?? '', /^oxlint: node_modules\/@oxlint\/binding-x\/oxlint\.node sha256 \w{12}, locked \w{12}: /)
  assert.equal(main(['check', '--repo', repo]), 0, 'advisory never fails')
  assert.equal(main(['check', '--repo', repo, '--strict']), 1, 'strict fails on a tampered binary')
  put(repo, { 'node_modules/@ast-grep/cli/ast-grep': 'new tool' })
  const added = drift(lock[platformKey()], digests(repo)).join('\n')
  assert.match(added, /ast-grep: node_modules\/@ast-grep\/cli\/ast-grep is not in the lock/)
  assert.deepEqual(drift(undefined, {}), [`no lock for ${platformKey()}: run supply-lock.ts record`])
  assert.match(drift({ x: { gone: 'aa' } }, {})[0] ?? '', /locked but missing/)
  put(repo, { 'supply-lock.json': '{"schema":"other"}' })
  assert.equal(main(['check', '--repo', repo]), 2)
  assert.equal(main(['nope', '--repo', repo]), 2)
  assert.ok(readFileSync(join(repo, 'supply-lock.json'), 'utf8').length > 0)
})
