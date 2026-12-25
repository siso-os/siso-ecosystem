// Pins every siso-field-manual flag: what it writes, prints and refuses.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { platform } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_MANUAL_REL } from '../src/field-manual.ts'
import { assertGolden } from './golden.ts'
import { json, mkDir } from './field-manual-home.ts'

const BIN = join(import.meta.dirname, '../bin/siso-field-manual.ts')
const cli = (args: readonly string[], home = mkDir()) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, NODE_TEST_CONTEXT: undefined } })

test('the CLI prints its schema for --help, -h and --schema, and self-tests', () => {
  for (const flag of ['--help', '-h', '--schema']) {
    const r = cli([flag])
    assert.equal(r.status, 0, flag)
    assertGolden('manual-cli-meta.json', r.stdout)
  }
  const st = cli(['--self-test'])
  assert.equal(st.status, 0, st.stderr)
  const { manualBytes, wallMs, ...rest } = JSON.parse(st.stdout)
  assert.deepEqual(rest, { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, tokens: 0, costUsd: 0 })
  assert.ok(manualBytes > 512 && wallMs >= 0)
  assert.ok(st.stdout.endsWith('\n'))
})

test('the CLI refuses the retired flags, an unknown argument and a bad staleness', () => {
  for (const flag of ['--install-profiles', '--apply', '--check', '--remove', '--profile=x', '--manual-ref']) {
    const r = cli([flag])
    assert.equal(r.status, 2)
    assert.equal(r.stderr, `siso-field-manual: ${flag} is gone: siso-stack install is the one writer of seat files (it carries the pointer)\n`)
  }
  const unknown = cli(['--nope'])
  assert.deepEqual([unknown.status, unknown.stderr], [2, 'siso-field-manual: unknown arg --nope\n'])
  for (const args of [['--refresh-if-stale', '-1'], ['--refresh-if-stale=x'], ['--refresh-if-stale']]) {
    const r = cli(args)
    assert.deepEqual([r.status, r.stderr], [2, 'siso-field-manual: --refresh-if-stale requires a non-negative number of seconds\n'], args.join(' '))
  }
})

test('the CLI writes, plans, prints and reports in each form', () => {
  const home = mkDir()
  const target = join(home, DEFAULT_MANUAL_REL)
  const planned = cli(['--dry-run', '--no-timestamp'], home)
  assert.equal(planned.status, 0, planned.stderr)
  assert.match(planned.stdout, new RegExp(`^siso-field-manual: planned ${target} \\(\\d+ B, sha256=[0-9a-f]{12}\\)\\n$`))
  assert.equal(existsSync(target), false)

  const wrote = cli([`--home=${home}`, '--no-timestamp'])
  const text = readFileSync(target, 'utf8')
  const sha = createHash('sha256').update(text).digest('hex')
  assert.equal(wrote.stdout, `siso-field-manual: wrote ${target} (${Buffer.byteLength(text)} B, sha256=${sha.slice(0, 12)})\n`)

  const out = join(mkDir(), 'manual.md')
  for (const args of [['--out', out], [`--out=${out}`]]) {
    const r = cli(['--home', home, '--json', '--no-timestamp', ...args])
    const { manual, ...rest } = JSON.parse(r.stdout)
    assert.deepEqual(rest, { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'siso-field-manual', tokens: 0, costUsd: 0 })
    assert.deepEqual(Object.keys(manual), ['outPath', 'bytes', 'sha256', 'written', 'dryRun', 'machine'])
    assert.equal(manual.outPath, out)
    assert.equal(manual.dryRun, false)
    assert.equal(manual.sha256, createHash('sha256').update(readFileSync(out)).digest('hex'))
    assert.equal(manual.bytes, readFileSync(out).length)
    assert.equal(manual.machine.os, platform())
    rmSync(out)
  }

  const scan = mkDir(), scan2 = mkDir()
  json(join(scan, 'package.json'), { scripts: { gates: 'g' } })
  json(join(scan2, 'package.json'), { scripts: { typecheck: 't' } })
  const printed = cli(['--home', home, '--stdout', '--no-timestamp', '--scan-root', scan, `--scan-root=${scan2}`, '--scan-root'])
  assert.equal(printed.status, 0, printed.stderr)
  assert.ok(printed.stdout.includes('(deterministic)'))
  assert.ok(printed.stdout.includes(`(\`${scan}\`): \`npm run gates\``))
  assert.ok(printed.stdout.includes(`(\`${scan2}\`): \`npm run typecheck\``))
  assert.equal(printed.stdout.includes(target), false)
  assert.match(cli(['--stdout'], home).stdout, /reference \(\d{4}-/)
})

test('the CLI --refresh-if-stale reports refreshed, fresh, quiet and JSON', () => {
  const home = mkDir()
  const target = join(home, DEFAULT_MANUAL_REL)
  const planned = cli(['--home', home, '--refresh-if-stale', '60', '--dry-run'])
  assert.equal(planned.status, 0)
  assert.equal(existsSync(target), false)
  const first = cli(['--home', home, '--refresh-if-stale', '1000000', '--no-timestamp'])
  assert.equal(first.stdout, `siso-field-manual: refreshed ${target}\n`)
  assert.ok(readFileSync(target, 'utf8').includes('(deterministic)'))
  assert.match(cli(['--home', home, '--refresh-if-stale=1000000']).stdout, /^siso-field-manual: fresh \([\d.]+s < 1000000s\)\n$/)
  const quiet = cli(['--home', home, '--refresh-if-stale=1000000', '--quiet'])
  assert.deepEqual([quiet.status, quiet.stdout], [0, ''])
  const { ageSeconds, ...rest } = JSON.parse(cli(['--home', home, '--refresh-if-stale=1000000', '--json']).stdout)
  assert.equal(typeof ageSeconds, 'number')
  assert.deepEqual(rest, {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'siso-field-manual', refreshed: false, outPath: target, tokens: 0, costUsd: 0,
  })
  const out = join(mkDir(), 'm.md'), scan = mkDir()
  json(join(scan, 'package.json'), { scripts: { gates: 'g' } })
  cli(['--home', home, '--refresh-if-stale=0', '--out', out, '--scan-root', scan])
  assert.ok(readFileSync(out, 'utf8').includes(`(\`${scan}\`)`))
})
