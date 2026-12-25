// SPDX-License-Identifier: MIT
// Catches: a kept table that is not the program's, not of this source, or not the whole of it. A table that is short, or that a program which
// failed wrote half of, answers the wrong question everywhere it is read.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put } from '../../test-support/harness.ts'

/** lut-core.sh for one core: did it end well, and what did it say? */
function make(core: string, env: Readonly<Record<string, string>> = {}): [boolean, string] {
  const { status, stdout, stderr } = spawnSync('bash', [join(import.meta.dirname, 'lut-core.sh'), core], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env },
  })
  return [status === 0, stdout + stderr]
}

test('the kept tables of shard-core are of its kept source and program', () => {
  const core = join(import.meta.dirname, 'shard-core'), rows = readFileSync(join(core, 'tables.sha256'), 'utf8').trim().split('\n').map((l) => l.split('  '))
  assert.deepEqual(rows.map(([, file]) => file), ['src/main.rt', 'shard-linux-x64', 'tables.txt', 'there.bin'])
  for (const [is, file = ''] of rows) {
    assert.equal(createHash('sha256').update(readFileSync(join(core, file))).digest('hex'), is, `${file}: KEEP=1 packages/formal/lut-core.sh shard`)
  }
  if (process.platform === 'linux' && process.arch === 'x64') assert.deepEqual(make('shard'), [true, 'there.bin: 4356 questions, every one there is\n'])
})

test('lut-core.sh keeps every answer, in order; it is red, and keeps nothing, on too many questions and on an answer of another length', (t) => {
  const dir = makeTmp(t, 'lut'), core = join(dir, 'echo-core'), table = join(core, 'all.bin')
  /** The program says every question back. */
  const run = (files: Readonly<Record<string, string>>, keep = ''): [boolean, string] => {
    put(core, { 'echo-linux-x64': '#!/bin/sh\ncat\n', 'src/main.rt': '', 'tables.txt': 'all.bin~7~2 3~3\n', ...files })
    chmodSync(join(core, 'echo-linux-x64'), 0o755)
    return make('echo', { CORES: dir, KEEP: keep })
  }
  for (const [files, why] of [
    [{ 'tables.txt': 'all.bin~7~256 256 2~4\n' }, /131072 questions are more than 65536/],
    [{ 'echo-linux-x64': '#!/bin/sh\ncat; echo\n' }, /did not get 3 bytes each/],
    [{ 'echo-linux-x64': '#!/bin/sh\ncat; exit 3\n' }, /did not get 3 bytes each/],
  ] as const) {
    const [green, said] = run(files, '1')
    assert.deepEqual([green, existsSync(table)], [false, false], said)
    assert.match(said, why)
  }
  assert.equal(run({}, '1')[0], true)
  assert.deepEqual([...readFileSync(table)], [0, 1].flatMap((a) => [0, 1, 2].flatMap((b) => [7, a, b])))
  assert.match(run({ 'src/main.rt': '// another rule' })[1], /the kept tables.sha256 is not this program's/)
  put(core, { 'all.bin': 'x' })
  assert.match(run({})[1], /the kept all.bin is not this program's/)
})
