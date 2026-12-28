// SPDX-License-Identifier: MIT
// Catches: a rattle-guard that refuses a contract, or could not read it, while prove-core.sh goes on; and a proof that goes on without one,
// or with one that is not the pinned one.
// Also a promise that the prover named and prove-core.sh did not read, so that a refused mistake was said to be not refused.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, put } from '../../test-support/harness.ts'

test('rattle-guard is asked before the proof, its no is a no, and only the pinned one is fetched; the only core of a slice stands in core/', (t) => {
  const named = { 'a-core/src/main.rt': '' }, only = { 'core/src/main.rt': '' }, says = 'echo "$@"; exit '
  const run = (
    cores: Readonly<Record<string, string>>, guard?: string, curl = 'exit 22', kept: readonly string[] = [], withProver = true,
  ): [number | null, string] => {
    const dir = makeTmp(t, 'prove'), prover = withProver ? { 'cargo-rattle': 'echo "to be proved"; exit 1' } : {}
    const bin = { ...prover, curl, ...(guard === undefined ? {} : { 'rattle-guard': guard }) }
    put(dir, { ...cores, ...Object.fromEntries(Object.entries(bin).map(([name, does]) => [`bin/${name}`, `#!/bin/sh\n${does}\n`])) })
    for (const name of Object.keys(bin)) chmodSync(join(dir, 'bin', name), 0o755)
    for (const sum of kept) {
      put(dir, { [`kept/rattle-guard-${sum}/rattle-guard`]: `#!/bin/sh\n${says}1\n` })
      chmodSync(join(dir, `kept/rattle-guard-${sum}/rattle-guard`), 0o755)
    }
    const { status, stdout } = spawnSync('bash', [join(import.meta.dirname, 'prove-core.sh'), 'a', 'a'], {
      encoding: 'utf8', timeout: 20_000, env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, TMPDIR: dir, CORES: dir, KEPT: join(dir, 'kept') },
    })
    return [status, stdout.replaceAll(/\S*\/(?=(?:a-)?core )/g, '')]
  }
  // None on the PATH: one that cannot be fetched, or has other bytes, is no reason to go on.
  assert.deepEqual(run(named), [2, ''])
  const corrupt = 'while [ "$1" != -fsSLo ]; do shift; done; echo other > "$2"'
  assert.deepEqual(run(named, undefined, corrupt), [2, 'g.tar.gz: FAILED\n'])
  assert.deepEqual(run(named, 'exit 0', corrupt, [], false), [2, 'r.tar.xz: FAILED\n'])
  for (const status of [1, 2]) {
    const cheat = `[ "$1" = scan ] && exit 0; echo "$@"; exit ${status}`
    assert.deepEqual(run(named, cheat), [1, 'cheat a-core --strict --format json\n'])
  }
  const sums = [...readFileSync(join(import.meta.dirname, 'prove-core.sh'), 'utf8').matchAll(/ guard=([0-9a-f]{64}) /g)].map((m) => m[1] ?? '')
  assert.equal(new Set(sums).size, 3)
  // One that an earlier run kept is asked, and not fetched again.
  assert.deepEqual(run(named, undefined, 'exit 22', sums), [1, 'scan a-core --fail-on high\nrattle-guard refuses the contracts of a\n'])
  assert.deepEqual(run(named, `${says}0`), [1, 'scan a-core --fail-on high\nto be proved\n'])
  assert.deepEqual(run(only, `${says}0`), [1, 'scan core --fail-on high\nto be proved\n'])
  for (const no of [1, 2]) assert.deepEqual(run(named, `${says}${no}`), [1, 'scan a-core --fail-on high\nrattle-guard refuses the contracts of a\n'])
})

test('a promise is read by its name, whatever the path to it is called', () => {
  const script = readFileSync(join(import.meta.dirname, 'prove-core.sh'), 'utf8'), named = /^named\(\) .*$/m.exec(script)?.[0]
  assert.ok(named, 'prove-core.sh reads the names in one place')
  const log = [
    '    goal returns-clause-kept, line 7 : x', '    goal returns-then-n-eq0-clause-in_order, line 31 : x',
    '    goal returns-then-most_frames-eq0-clause-none_is_early, line 454 : x', '    goal loop-clause-not_a_promise, line 9 : x',
    '    pub f-returns-then-n-eq0-clause-in_order {l} : an answer to write, not a goal',
  ].join('\n')
  const { stdout } = spawnSync('bash', ['-c', `${named}\nnamed`], { encoding: 'utf8', input: log, timeout: 20_000 })
  assert.equal(stdout, 'kept 7\nin_order 31\nnone_is_early 454\n')
})

test('the pinned compiler reproduces existing bytes and upgrades on an explicit rebuild', (t) => {
  const dir = makeTmp(t, 'compiler')
  put(dir, {
    'legacy-core/legacy-linux-x64': 'legacy program',
    'bin/sha256sum': '#!/bin/sh\necho 52728b8b97602ca056300067e6fddafdcf9b150250af4f58a7cc827526d2e151\n',
    'bin/rattle-guard': '#!/bin/sh\nexit 0\n',
    'bin/curl': '#!/bin/sh\nfor arg do echo "$arg"; done\nexit 22\n',
  })
  for (const name of ['curl', 'rattle-guard', 'sha256sum']) chmodSync(join(dir, 'bin', name), 0o755)
  const version = (core: string, keep: string) => {
    const result = spawnSync('bash', [join(import.meta.dirname, 'prove-core.sh'), core, 'example'], {
      encoding: 'utf8', timeout: 20_000, env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, TMPDIR: dir, CORES: dir, KEEP: keep },
    })
    assert.equal(result.status, 2)
    return result.stdout
  }
  assert.match(version('legacy', ''), /download\/v0\.1\.0-preview\.2\/rattle-x86_64-linux\.tar\.xz/)
  for (const output of [version('legacy', '1'), version('new', '')]) {
    assert.match(output, /download\/v0\.1\.0-preview\.3\/rattle-x86_64-linux\.tar\.xz/)
  }
})
