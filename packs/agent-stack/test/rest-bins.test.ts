// Exact usage, output and exit codes of the cockpit, showcase, prompt, guard and compatibility commands.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import * as cytoCockpit from '../bin/cyto-cockpit.ts'
import * as cytoInstall from '../bin/cyto-install.ts'
import * as cytoShowcase from '../bin/cyto-showcase.ts'
import { main as cockpit } from '../bin/siso-cockpit.ts'
import { main as install } from '../bin/siso-install.ts'
import { main as oracle } from '../bin/siso-oracle-membrane-guard.ts'
import { main as gate } from '../bin/siso-self-test-gate.ts'
import { main as showcase } from '../bin/siso-showcase.ts'
import { ROOT } from '../src/brand.ts'
import { RENDERED_NAMES } from '../src/cockpit.ts'
import { capture, timeless, tmp } from './rest-capture.ts'
import { creatorListFile } from './helpers.ts'

const at = (rel: string) => join(import.meta.dirname, '..', rel)

test('the old command names are the new commands, and stay runnable', () => {
  assert.equal(cytoCockpit.main, cockpit)
  assert.equal(cytoInstall.main, install)
  assert.equal(cytoShowcase.main, showcase)
  for (const bin of ['cyto-cockpit', 'cyto-install', 'cyto-showcase', 'siso-cockpit', 'siso-showcase', 'siso-prompt']) {
    assert.equal(readFileSync(at(`bin/${bin}.ts`), 'utf8').split('\n')[0], '#!/usr/bin/env node', bin)
  }
  for (const bin of ['atomic-write', 'bin-sync', 'ci-stall-guard', 'oracle-membrane-guard', 'self-test-gate', 'stdout-diet']) {
    assert.equal(readFileSync(at(`bin/siso-${bin}.ts`), 'utf8').split('\n')[0], '#!/usr/bin/env -S node --no-warnings=ExperimentalWarning', bin)
  }
})

const run = (main: (argv: string[]) => number, argv: string[]) => capture(() => {
  const log = console.log, error = console.error
  console.log = (...a: unknown[]) => { process.stdout.write(`${a.join(' ')}\n`) }
  console.error = (...a: unknown[]) => { process.stderr.write(`${a.join(' ')}\n`) }
  try { return main(argv) } finally { console.log = log; console.error = error }
})

const COCKPIT_USAGE = `usage: siso-cockpit render --roles <roles.json> [--out <dir>]
       siso-cockpit exit-drill --roles <roles.json> [--dir <rendered dir>]`

test('cockpit command line', () => {
  const r = (argv: string[]) => { const x = run(cockpit, argv); return [x.value, x.out, x.err] }
  for (const h of ['-h', '--help']) assert.deepEqual(r([h]), [0, `${COCKPIT_USAGE}\n`, ''])
  assert.deepEqual(r(['nope']), [1, '', `${COCKPIT_USAGE}\n`])
  assert.deepEqual(r(['render', '--dir', 'x']), [1, '', `unknown argument: --dir\n${COCKPIT_USAGE}\n`])
  assert.deepEqual(r(['exit-drill', '--out', 'x']), [1, '', `unknown argument: --out\n${COCKPIT_USAGE}\n`])
  const required = [1, '', `--roles <file> is required and must exist\n${COCKPIT_USAGE}\n`]
  assert.deepEqual(r(['render']), required)
  assert.deepEqual(r(['render', '--roles', join(tmp(), 'no')]), required)
  const bad = join(tmp(), 'roles.json')
  writeFileSync(bad, '{}')
  const invalid = run(cockpit, ['render', '--roles', bad])
  assert.equal(invalid.value, 1)
  assert.match(invalid.err, /^invalid roles\.json:\n- .+\n- /)
})

test('cockpit renders, then drills what it rendered', () => {
  const roles = at('examples/acme-roles.json')
  const out = join(tmp(), 'deep/out')
  const rendered = run(cockpit, ['render', '--roles', roles, '--out', out])
  const seats = (JSON.parse(readFileSync(roles, 'utf8')) as { seats: unknown[] }).seats.length
  assert.deepEqual([rendered.value, rendered.out], [0, `cockpit: ${seats} seats rendered to ${out} (${RENDERED_NAMES.join(', ')})\n`])
  for (const n of RENDERED_NAMES) assert.equal(existsSync(join(out, n)), true, n)
  const good = run(cockpit, ['exit-drill', '--roles', roles, '--dir', out])
  const memory = run(cockpit, ['exit-drill', '--roles', roles])
  assert.equal(good.value, 0)
  assert.equal(good.out, memory.out)
  assert.match(good.out, /^PASS file-set: 4 files\n/)
  assert.ok(good.out.endsWith('exit drill: PASS (sisoRuntimeDeps=0)\n'))
  const empty = run(cockpit, ['exit-drill', '--roles', roles, '--dir', tmp()])
  assert.equal(empty.value, 2)
  assert.match(empty.out, /^FAIL file-set: expected .*; got nothing\n/)
  assert.match(empty.out, /exit drill: FAIL \(sisoRuntimeDeps=\d+\)\n$/)
  writeFileSync(join(out, RENDERED_NAMES[0] ?? ''), 'tampered')
  assert.equal(run(cockpit, ['exit-drill', '--roles', roles, '--dir', out]).value, 2)
})

test('showcase command line', () => {
  const usage = 'usage: siso-showcase <brief.json> --brand acme|siso [--out <dir>] [--creator-hashes <file>]'
  const r = (argv: string[]) => { const x = run(showcase, argv); return [x.value, x.out, x.err] }
  for (const h of ['-h', '--help']) assert.deepEqual(r([h]), [0, `${usage}\n`, ''])
  for (const argv of [[], ['brief.json'], ['--brand', 'acme']]) assert.deepEqual(r(argv), [1, '', `${usage}\n`])
  assert.deepEqual(r(['a', 'b']), [1, '', `unknown argument: b\n${usage}\n`])
  assert.deepEqual(r(['--wat']), [1, '', `unknown argument: --wat\n${usage}\n`])
  assert.deepEqual(r(['a', '--brand', 'zzz']), [1, '', 'unknown brand "zzz" (acme|siso)\n'])
})

test('showcase writes a deck, counts creator lists once and refuses leaks', () => {
  const saved = [process.env['SISO_CREATOR_HASHES'], process.env['CYTO_CREATOR_HASHES']]
  const brief = at('examples/acme-v3-brief.json')
  const slug = (JSON.parse(readFileSync(brief, 'utf8')) as { slug: string }).slug
  const out = join(tmp(), 'deck')
  const lines = (lists: string) => {
    const size = (f: string) => readFileSync(join(out, f)).length
    return `leak scan: clean${lists}\nwrote ${join(out, 'index.html')} (${size('index.html')} B)\n` +
      `wrote ${join(out, 'fragment.html')} (${size('fragment.html')} B)\npublish: show-page ${out} acme-${slug}\n`
  }
  try {
    delete process.env['SISO_CREATOR_HASHES']
    delete process.env['CYTO_CREATOR_HASHES']
    const plain = run(showcase, [brief, '--brand', 'acme', '--out', out])
    assert.deepEqual([plain.value, plain.out], [0, lines('')])
    const list = creatorListFile()
    process.env['SISO_CREATOR_HASHES'] = list
    process.env['CYTO_CREATOR_HASHES'] = list
    assert.equal(run(showcase, [brief, '--brand', 'acme', '--out', out, '--creator-hashes', list]).out, lines(', 1 creator list(s)'))
    process.env['CYTO_CREATOR_HASHES'] = creatorListFile()
    assert.equal(run(showcase, [brief, '--brand', 'acme', '--out', out]).out, lines(', 2 creator list(s)'))
    const leaky = join(tmp(), 'brief.json')
    const mail = ['a', 'example.com'].join('@')
    writeFileSync(leaky, readFileSync(brief, 'utf8').replace(/"title":\s*"/, `"title": "${mail} `))
    const refused = run(showcase, [leaky, '--brand', 'acme', '--out', join(tmp(), 'no')])
    assert.equal(refused.value, 2)
    assert.match(refused.err, /^refused: .* leak finding\(s\): email\/email\n {2}email\/email a@e…\[13 chars\]\n/)
    const missing = run(showcase, [join(tmp(), 'none.json'), '--brand', 'acme'])
    assert.equal(missing.value, 1)
    assert.match(missing.err, /ENOENT/)
  } finally {
    for (const [i, k] of ['SISO_CREATOR_HASHES', 'CYTO_CREATOR_HASHES'].entries()) {
      if (saved[i] === undefined) delete process.env[k]
      else process.env[k] = saved[i]
    }
  }
})

test('guard commands print usage, pass their self-tests and hand the rest to the core', () => {
  const usage = (id: string, first: string) => `${JSON.stringify({
    schema: 'siso.cast-abi/1', ok: true, id, tier: 'T0-cantrip', tokens: 0, costUsd: 0, usage: [first, `${id} --self-test [--json]`],
  })}\n`
  const oracleUsage = usage('siso-oracle-membrane-guard',
    'siso-oracle-membrane-guard --repo <dir> [--base-ref HEAD] [--mutable "src/**"] [--immutable "test/**"] [--json]')
  const gateUsage = usage('siso-self-test-gate',
    'siso-self-test-gate --validator "<cmd>" --fixtures <dir> --target-glob "<glob>" [--cwd <dir>] [--json]')
  for (const argv of [[], ['--help'], ['-h'], ['x', '-h']]) {
    for (const [main, want] of [[oracle, oracleUsage], [gate, gateUsage]] as const) {
      const r = run(main, argv)
      assert.deepEqual([r.value, r.out], [0, want], argv.join(' '))
    }
  }
  const o = run(oracle, ['--self-test'])
  assert.deepEqual([o.value, timeless(JSON.parse(o.out))], [0, {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, cleanOk: true, plantedTamperCaught: true, plantedSecretCaught: true, tokens: 0, costUsd: 0,
  }])
  const g = run(gate, ['--self-test'])
  assert.deepEqual([g.value, timeless(JSON.parse(g.out))], [0, {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, realValidatorPassed: true, plantedNoopCaught: true, spellVerifySelfTestOk: true,
    tokens: 0, costUsd: 0,
  }])
  for (const main of [oracle, gate]) {
    const withJson = run(main, ['--json', '--nonsense'])
    const without = run(main, ['--nonsense'])
    assert.notEqual(without.value, 0)
    assert.deepEqual([withJson.value, withJson.err], [without.value, without.err])
  }
  assert.ok(ROOT)
})

test('oracle self-test tampers with the same tracked test that it seeded', (t) => {
  const writes = t.mock.method(fs, 'writeFileSync')
  syncBuiltinESMExports()
  try {
    assert.equal(run(oracle, ['--self-test']).value, 0)
    const fixtures = writes.mock.calls.map((c) => c.arguments).filter(([path]) => String(path).endsWith('/oracle.test.ts'))
    const initial = String(fixtures[0]?.[0])
    assert.match(initial, /\/test\/oracle\.test\.ts$/)
    assert.deepEqual(fixtures.map(([path, body]) => [path, body]), [
      [initial, 'export const assertOk = true\n'],
      [initial, 'export const assertOk = false // tampered\n'],
    ])
  } finally { writes.mock.restore(); syncBuiltinESMExports() }
})
