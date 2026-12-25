// SPDX-License-Identifier: MIT
// Catches: a rattle-guard that refuses a contract, or could not read it, while prove-core.sh goes on; and one that has to be there for a proof.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put } from '../../test-support/harness.ts'

test('rattle-guard is asked where it is installed, its no is a no, and without it the proof goes on; the only core of a slice stands in core/', (t) => {
  const run = (cores: Readonly<Record<string, string>>, guard?: string): [number | null, string] => {
    const dir = makeTmp(t, 'prove'), bin = { 'cargo-rattle': 'echo "to be proved"; exit 1', ...(guard === undefined ? {} : { 'rattle-guard': guard }) }
    put(dir, { ...cores, ...Object.fromEntries(Object.entries(bin).map(([name, does]) => [`bin/${name}`, `#!/bin/sh\n${does}\n`])) })
    for (const name of Object.keys(bin)) chmodSync(join(dir, 'bin', name), 0o755)
    const { status, stdout } = spawnSync('bash', [join(import.meta.dirname, 'prove-core.sh'), 'a', 'a'], {
      encoding: 'utf8', timeout: 20_000, env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, TMPDIR: dir, CORES: dir },
    })
    return [status, stdout.replaceAll(/\S*\/(?=(?:a-)?core )/g, '')]
  }
  const named = { 'a-core/src/main.rt': '' }, only = { 'core/src/main.rt': '' }, says = 'echo "$@"; exit '
  assert.deepEqual(run(named), [1, 'to be proved\n'])
  assert.deepEqual(run(named, `${says}0`), [1, 'scan a-core --fail-on high\nto be proved\n'])
  assert.deepEqual(run(only, `${says}0`), [1, 'scan core --fail-on high\nto be proved\n'])
  for (const no of [1, 2]) assert.deepEqual(run(named, `${says}${no}`), [1, 'scan a-core --fail-on high\nrattle-guard refuses the contracts of a\n'])
})
