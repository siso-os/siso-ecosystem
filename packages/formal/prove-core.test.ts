// SPDX-License-Identifier: MIT
// Catches: a rattle-guard that refuses a contract, or could not read it, while prove-core.sh goes on; and a proof that goes on without one,
// or with one that is not the pinned one.
// Also a promise that the prover named and prove-core.sh did not read, so that a refused mistake was said to be not refused.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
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

test('pre-installed cargo-rattle on PATH activates KEPT/verdicts and invalidates on binary or script byte changes', (t) => {
  const dir = makeTmp(t, 'verdict-cache')
  const binDir = join(dir, 'bin')
  const keptDir = join(dir, 'kept')
  const logFile = join(dir, 'prove-calls.log')
  const rattlePath = join(binDir, 'rattle')
  const cargoRattlePath = join(binDir, 'cargo-rattle')
  const scriptCopy = join(dir, 'prove-core.sh')
  copyFileSync(join(import.meta.dirname, 'prove-core.sh'), scriptCopy)
  chmodSync(scriptCopy, 0o755)
  const stubRattle = [
    '#!/bin/sh',
    'if grep -q "pub fn planted" target/prove/in/demo/src/main.rt 2>/dev/null; then',
    '  printf \'warning[always_true]: this `ensures` clause of `planted` is always true\\n\'',
    'else',
    '  printf \'note: --lint-contracts found nothing to warn of\\n\'',
    'fi',
  ].join('\n')
  const stubCargoRattle = [
    '#!/bin/sh',
    'case "$1" in',
    '  new) mkdir -p "$2" ;;',
    '  prove)',
    '    if [ "${2:-}" = "-v" ]; then',
    '      mkdir -p target/prove/in/demo/src target/prove/bin',
    '      cp src/main.rt target/prove/in/demo/src/main.rt',
    '      printf "demo-bin" > target/prove/bin/demo',
    '      chmod 755 target/prove/bin/demo',
    `      printf '  Running \`%s theorem --crate-name demo --output target/prove/out.theorem --input src/main.rt\`\\n' "${rattlePath}"`,
    '      exit 0',
    '    fi',
    '    echo prove >> "$PROVE_LOG"',
    '    echo "    goal returns-clause-ok, line 2 : failed"',
    '    exit 1 ;;',
    '  build)',
    '    mkdir -p target/debug',
    '    printf "demo-bin" > target/debug/demo',
    '    chmod 755 target/debug/demo ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n')
  put(dir, {
    'demo-core/src/main.rt': 'pub fn check(n: u64) -> u64\n  ensures ok { result == n }\n{\n  n + 0\n}\n',
    'demo-core/specs/Lib.antt': '-- spec\n',
    'demo-core/proofs/p.txt': '-- proof\n',
    'demo-core/demo-linux-x64': 'demo-bin',
    'demo-core/mistakes.txt': 'bad~n + 0~n + 1\n',
    'bin/rattle-guard': '#!/bin/sh\nexit 0\n',
    'bin/rattle': `${stubRattle}\n`,
    'bin/cargo-rattle': `${stubCargoRattle}\n`,
  })
  for (const name of ['rattle-guard', 'rattle', 'cargo-rattle']) chmodSync(join(binDir, name), 0o755)
  const run = (script: string) => {
    const res = spawnSync('bash', [script, 'demo', 'demo'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: `${binDir}:${process.env['PATH'] ?? '/usr/bin:/bin'}`,
        TMPDIR: dir,
        CORES: dir,
        KEPT: keptDir,
        TEST: 'true',
        JOBS: '1',
        PROVE_LOG: logFile,
      },
    })
    assert.equal(res.status, 0, res.stdout + res.stderr)
    return res.stdout
  }
  // 1) First run populates KEPT/verdicts even though cargo-rattle came from PATH (not $tools).
  assert.match(run(scriptCopy), /^0 of them are remembered/m)
  const verdictsDir = join(keptDir, 'verdicts')
  assert.equal(readdirSync(verdictsDir).length, 1)
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1)
  // 2) Second run hits the verdict cache and skips invoking cargo-rattle prove for the mistake.
  assert.match(run(scriptCopy), /^1 of them are remembered/m)
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1)
  // 3) Modifying cargo-rattle binary bytes invalidates the prover key and forces recomputation.
  writeFileSync(cargoRattlePath, `${stubCargoRattle}\n# binary-bump\n`, { mode: 0o755 })
  assert.match(run(scriptCopy), /^0 of them are remembered/m)
  assert.equal(readdirSync(verdictsDir).length, 2)
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 2)
  // 4) Modifying prove-core.sh invalidates the prover key and forces recomputation.
  writeFileSync(scriptCopy, `${readFileSync(scriptCopy, 'utf8')}\n# script-bump\n`, { mode: 0o755 })
  assert.match(run(scriptCopy), /^0 of them are remembered/m)
  assert.equal(readdirSync(verdictsDir).length, 3)
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 3)
})

test('check_sha256 works with sha256sum only, shasum only, and fails cleanly when neither exists', (t) => {
  const scriptPath = join(import.meta.dirname, 'prove-core.sh')
  const script = readFileSync(scriptPath, 'utf8')
  assert.equal(spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' }).status, 0)
  const helper = /^check_sha256\(\) \{\n[\s\S]*?\n\}/m.exec(script)?.[0]
  assert.ok(helper, 'prove-core.sh defines check_sha256()')
  const withoutHelper = script.replace(helper, '')
  assert.doesNotMatch(withoutHelper, /\bshasum -a 256 -c\b/)
  assert.doesNotMatch(withoutHelper, /\bsha256sum -c\b/)

  const dir = makeTmp(t, 'sha256')
  const target = join(dir, 'payload.bin')
  writeFileSync(target, 'portable-digest-check\n')
  const good = createHash('sha256').update('portable-digest-check\n').digest('hex')
  const bad = '0'.repeat(64)
  const nodeCheck = [
    'const fs=require("fs"),c=require("crypto");',
    'const line=fs.readFileSync(0,"utf8").trim(),i=line.indexOf("  ");',
    'const sum=line.slice(0,i),file=line.slice(i+2);',
    'const got=c.createHash("sha256").update(fs.readFileSync(file)).digest("hex");',
    'if(got!==sum){console.log(file+": FAILED");process.exit(1)}',
  ].join('')
  const makeStub = (binDir: string, name: string, expectArgs: string) => {
    const body = `#!/bin/sh\n[ "$*" = "${expectArgs}" ] || exit 99\nexec "${process.execPath}" -e '${nodeCheck}'\n`
    put(dir, { [`${binDir}/${name}`]: body })
    chmodSync(join(dir, binDir, name), 0o755)
  }

  const realSha256 = spawnSync('sh', ['-c', 'command -v sha256sum'], { encoding: 'utf8' }).stdout.trim()
  put(dir, { 'only-sha256sum/.keep': '', 'only-shasum/.keep': '', 'empty-bin/.keep': '' })
  if (realSha256) symlinkSync(realSha256, join(dir, 'only-sha256sum', 'sha256sum'))
  else makeStub('only-sha256sum', 'sha256sum', '-c -')
  makeStub('only-shasum', 'shasum', '-a 256 -c -')

  const realBash = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim()
  const invoke = (binDir: string, digest: string) =>
    spawnSync(realBash, ['-c', `${helper}\ncheck_sha256`], {
      encoding: 'utf8',
      input: `${digest}  ${target}\n`,
      env: { PATH: join(dir, binDir) },
    })

  for (const binDir of ['only-sha256sum', 'only-shasum']) {
    assert.equal(invoke(binDir, good).status, 0, `${binDir} should accept valid digest`)
    assert.notEqual(invoke(binDir, bad).status, 0, `${binDir} should reject wrong digest`)
  }
  const missing = invoke('empty-bin', good)
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /neither sha256sum nor shasum found/)
})
