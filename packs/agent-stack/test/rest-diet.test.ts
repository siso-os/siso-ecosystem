// Exact reports, compression layout and CLI text of stdout-diet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_BUDGET_BYTES, runStdoutDiet } from '../src/stdout-diet.ts'
import { main, META } from '../bin/siso-stdout-diet.ts'
import { capture, timeless, tmp } from './rest-capture.ts'

const node = (script: string) => ['node', '-e', script]
const say = (text: string) => ['node', '-e', `process.stdout.write(${JSON.stringify(text)})`]
const base = {
  schema: 'siso.cast-abi/1', scriptId: 'siso-stdout-diet', truncated: false, rawBytes: 0, outputBytes: 0, budgetBytes: 4096,
  spillPath: null, preservedErrorLines: 0, tokens: 0, costUsd: 0,
}

test('empty command and dry run give the whole report', () => {
  assert.equal(DEFAULT_BUDGET_BYTES, 4096)
  assert.deepEqual(timeless(runStdoutDiet({ cmd: [] })), { ...base, ok: false, exitCode: 2, summary: 'missing command after --' })
  assert.deepEqual(timeless(runStdoutDiet({ cmd: ['a', 'b c'], dryRun: true, budgetBytes: 10 })),
    { ...base, ok: true, exitCode: 0, budgetBytes: 256, summary: 'dry-run: a b c', dryRun: true })
})

test('small output passes through with exact bytes, streams and exit codes', () => {
  assert.deepEqual(timeless(runStdoutDiet({ cmd: say('héllo\n') })),
    { ...base, ok: true, exitCode: 0, rawBytes: 7, outputBytes: 7, summary: 'héllo\n' })
  assert.equal(runStdoutDiet({ cmd: node('process.stdout.write("out");process.stderr.write("err")') }).summary, 'out\nerr')
  assert.equal(runStdoutDiet({ cmd: node('process.stderr.write("err")') }).summary, 'err')
  const failed = runStdoutDiet({ cmd: node('process.exit(3)') })
  assert.deepEqual([failed.ok, failed.exitCode, failed.summary], [false, 3, ''])
  const killed = runStdoutDiet({ cmd: node('process.kill(process.pid, "SIGKILL")') })
  assert.deepEqual([killed.ok, killed.exitCode], [false, 1])
  const gone = runStdoutDiet({ cmd: ['siso-no-such-binary'] })
  assert.deepEqual([gone.ok, gone.exitCode, gone.summary], [false, 2, 'spawnSync siso-no-such-binary ENOENT'])
  const dir = tmp()
  writeFileSync(join(dir, 'marker'), 'here')
  assert.equal(runStdoutDiet({ cmd: node('process.stdout.write(require("fs").readFileSync("marker","utf8"))'), cwd: dir }).summary, 'here')
  const exact = runStdoutDiet({ cmd: say('x'.repeat(256)), budgetBytes: 256, spillDir: dir })
  assert.deepEqual([exact.truncated, exact.spillPath, exact.outputBytes], [false, null, 256])
})

/** The layout the compressor promises: head, marker, clipped error block, tail, filling the budget. ASCII input only. */
function expectText(raw: string, budget: number, spillPath: string, errors: string[]) {
  const marker = `\n...[stdout-diet: ${raw.length} B -> <=${budget} B | full log: ${spillPath}]...\n`
  const avail = Math.max(64, budget - marker.length)
  const block = errors.length ? `[ERRORS PRESERVED (${errors.length})]\n${errors.join('\n')}\n` : ''
  const err = block.slice(0, Math.floor(avail * 0.45))
  const rem = Math.max(32, avail - err.length)
  const head = Math.floor(rem * 0.45)
  return `${raw.slice(0, head)}${marker}${err}${raw.slice(raw.length - Math.max(16, rem - head))}`.slice(0, budget)
}
const lines = (n: number, at: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => at[i + 1] ?? `line ${i + 1} ........`).join('\n')

test('oversized text keeps head, numbered unique error lines and tail within the budget, and spills the full log', () => {
  const dir = tmp()
  const long = `ERROR ${'y'.repeat(300)}`
  const raw = lines(400, { 100: 'ERROR one', 101: 'ERROR one', 200: long, 300: 'TypeError: two' })
  const rep = runStdoutDiet({ cmd: say(raw), budgetBytes: 2000, spillDir: dir })
  const spill = rep.spillPath ?? ''
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 10)
  assert.match(spill.slice(dir.length), new RegExp(`^/stdout-diet-\\d{13}-${hash}\\.log$`))
  assert.equal(readFileSync(spill, 'utf8'), raw)
  const want = expectText(raw, 2000, spill, ['L100: ERROR one', `L200: ${long.slice(0, 220)}`, 'L300: TypeError: two'])
  assert.equal(rep.summary, want)
  assert.deepEqual(timeless(rep), {
    ...base, ok: true, exitCode: 0, truncated: true, rawBytes: raw.length, outputBytes: 2000, budgetBytes: 2000, spillPath: spill,
    preservedErrorLines: 3, summary: want,
  })
})

test('the error block is capped at 12 lines and 45% of the room; no errors means no block', () => {
  const dir = tmp()
  const errs = Array.from({ length: 30 }, (_, i) => `FATAL number ${i + 1}`)
  const raw = `${errs.join('\r\n')}\r\n${lines(100)}`
  const rep = runStdoutDiet({ cmd: say(raw), budgetBytes: 600, spillDir: dir })
  assert.equal(rep.preservedErrorLines, 12)
  assert.equal(rep.summary, expectText(raw, 600, rep.spillPath ?? '', errs.slice(0, 12).map((e, i) => `L${i + 1}: ${e}`)))
  const quiet = lines(200)
  const none = runStdoutDiet({ cmd: say(quiet), budgetBytes: 700, spillDir: dir })
  assert.deepEqual([none.preservedErrorLines, none.summary], [0, expectText(quiet, 700, none.spillPath ?? '', [])])
  assert.equal('jsonStructural' in none, false)
  const tiny = runStdoutDiet({ cmd: say(quiet), budgetBytes: 256, spillDir: join(dir, 'd'.repeat(200)) })
  assert.equal(tiny.outputBytes, 256)
  assert.equal(tiny.summary, expectText(quiet, 256, tiny.spillPath ?? '', []))
  assert.ok(statSync(join(dir, 'd'.repeat(200))).isDirectory())
})

test('the default budget and spill folder apply', () => {
  const rep = runStdoutDiet({ cmd: say('z'.repeat(4097)) })
  assert.deepEqual([rep.truncated, rep.budgetBytes, rep.outputBytes <= 4096], [true, 4096, true])
  assert.equal(join(rep.spillPath ?? '', '..'), join(tmpdir(), 'siso-stdout-diet'))
})

const shrunk = (raw: string, spill: string, data: unknown) => JSON.stringify({ _truncated: true, _rawBytes: raw.length, _spillPath: spill, data })
const cut = (s: string, n: number) => `${s.slice(0, n)}…(+${s.length - n}c)`

test('oversized JSON shrinks by tiers and stays parseable', () => {
  const dir = tmp()
  const str = 's'.repeat(300)
  const items = Array.from({ length: 30 }, () => str)
  const raw = `  ${JSON.stringify(items)}\n`
  for (const [budget, arr, max] of [[1300, 8, 120], [600, 4, 80], [330, 2, 48]] as const) {
    const rep = runStdoutDiet({ cmd: say(raw), budgetBytes: budget, spillDir: dir })
    const data = [...Array.from({ length: arr }, () => cut(str, max)), `…(+${30 - arr} items)`]
    assert.equal(rep.summary, shrunk(raw, rep.spillPath ?? '', data), `budget ${budget}`)
    assert.deepEqual([rep.jsonStructural, rep.preservedErrorLines, rep.truncated, rep.ok], [true, 0, true, true])
  }
  const wide = JSON.stringify(Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [k, str])))
  const data = { a: cut(str, 24), b: cut(str, 24), c: cut(str, 24), _omittedKeys: 3 }
  const probe = runStdoutDiet({ cmd: say(wide), budgetBytes: 256, spillDir: dir }).spillPath ?? '' // every spill name here has this length
  const exact = Buffer.byteLength(shrunk(wide, probe, data))
  assert.ok(exact > 256)
  const smallest = runStdoutDiet({ cmd: say(wide), budgetBytes: exact, spillDir: dir })
  assert.equal(smallest.summary, shrunk(wide, smallest.spillPath ?? '', data))
  assert.equal(runStdoutDiet({ cmd: say(wide), budgetBytes: exact - 1, spillDir: dir }).jsonStructural, undefined)
})

test('JSON shrinking keeps scalars, omits extra keys and stops at depth', () => {
  const dir = tmp()
  const wide = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`k${i}`, i]))
  const value = {
    n: 1, t: true, z: null, exact: 'e'.repeat(120), eight: [1, 2, 3, 4, 5, 6, 7, 8], deep: { a: { b: { c: { d: { e: { f: 1 } } } } } }, wide,
  }
  const raw = `${JSON.stringify(value)}${' '.repeat(3000)}`
  const rep = runStdoutDiet({ cmd: say(raw), budgetBytes: 1500, spillDir: dir })
  const kept = { ...Object.fromEntries(Object.entries(wide).slice(0, 24)), _omittedKeys: 2 }
  assert.equal(rep.summary, shrunk(raw, rep.spillPath ?? '', { ...value, deep: { a: { b: { c: { d: { e: '[…]' } } } } }, wide: kept }))
  const full = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`k${i}`, i]))
  const edge = `${JSON.stringify(full)}${' '.repeat(3000)}`
  const all = runStdoutDiet({ cmd: say(edge), budgetBytes: 1500, spillDir: dir })
  assert.equal(all.summary, shrunk(edge, all.spillPath ?? '', full))
})

test('broken JSON and JSON that cannot fit fall back to text', () => {
  const dir = tmp()
  for (const raw of [`{${'x'.repeat(900)}`, JSON.stringify(Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`k${i}${'q'.repeat(400)}`, i])))]) {
    const rep = runStdoutDiet({ cmd: say(raw), budgetBytes: 400, spillDir: dir })
    assert.equal(rep.summary, expectText(raw, 400, rep.spillPath ?? '', []))
    assert.equal('jsonStructural' in rep, false)
  }
})

const run = (argv: string[]) => capture(() => main(argv))

test('CLI prints META for no args, help and schema', () => {
  for (const argv of [[], ['--help'], ['-h'], ['x', '--schema']]) {
    const r = run(argv)
    assert.deepEqual([r.value, r.out], [0, `${JSON.stringify(META)}\n`], argv.join(' '))
  }
  assert.deepEqual(JSON.parse(JSON.stringify(META)), {
    schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'siso-stdout-diet', title: 'Bounded Stdout Wrapper with Error Preservation and Spill Log',
    description: 'Wraps any command, caps stdout to budget-bytes preserving ERROR lines + head/tail, and spills full log to disk.',
    tier: 'T0-cantrip', tokens: 0, costUsd: 0,
    exitCodes: { 0: 'wrapped-cmd-pass', 1: 'wrapped-cmd-fail', 2: 'usage-or-spawn-error' },
    inputs: {
      'budget-bytes': { type: 'integer', default: 4096, min: 256, description: 'Max bytes emitted in summary' },
      'spill-dir': { type: 'path', allowAbsolute: true, description: 'Directory for full spilled logs' },
      cmd: { type: 'string', required: true, description: 'Command after -- separator' },
    },
  })
})

test('CLI flags, refusals and plain output', () => {
  for (const argv of [['--budget-bytes', '300', '--dry-run', '--json', '--', 'echo', 'hi'], ['--budget-bytes=300', '--dry-run', '--json', '--cmd',
    ' echo  hi ']]) {
    const rep = JSON.parse(run(argv).out)
    assert.deepEqual([rep.budgetBytes, rep.summary, rep.dryRun], [300, 'dry-run: echo hi', true])
  }
  assert.equal(JSON.parse(run(['--json', '--budget-bytes']).out).budgetBytes, 4096)
  const unknown = run(['--nope', '--', 'echo'])
  assert.deepEqual([unknown.value, unknown.err, unknown.out], [2, 'siso-stdout-diet: unknown flag --nope\n', ''])
  for (const bad of ['255', 'abc', 'Infinity']) {
    const r = run(['--budget-bytes', bad, '--', 'echo'])
    assert.deepEqual([r.value, r.err, r.out], [2, 'siso-stdout-diet: --budget-bytes must be >= 256\n', ''], bad)
  }
  assert.equal(run(['--budget-bytes', '256', '--dry-run', '--', 'echo']).value, 0)
  const bare = run(['--', ...say('no newline')])
  assert.deepEqual([bare.value, bare.out, bare.err], [0, 'no newline\n', ''])
  assert.equal(run(['--', ...say('one\n')]).out, 'one\n')
  assert.equal(run(['--', ...node('process.exit(4)')]).value, 4)
  const dir = tmp()
  for (const flags of [['--spill-dir', dir], [`--spill-dir=${dir}`]]) {
    const r = run([...flags, '--budget-bytes', '256', '--json', '--', ...say('q'.repeat(500))])
    const rep = JSON.parse(r.out)
    assert.equal(join(rep.spillPath, '..'), dir)
    const plain = run([...flags, '--budget-bytes', '256', '--', ...say('q'.repeat(500))])
    assert.match(plain.err, new RegExp(`^\\[siso-stdout-diet\\] spilled 500 B -> ${dir}/stdout-diet-\\d+-[0-9a-f]{10}\\.log\\n$`))
  }
})

test('CLI self-test reports the planted defect it caught', () => {
  const r = run(['--self-test'])
  const rep = JSON.parse(r.out)
  assert.equal(r.value, 0)
  assert.ok(rep.outputBytes <= 4096 && rep.rawBytes > 100_000)
  assert.deepEqual(timeless(rep), {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, happyOk: true, plantedDefectCaught: true, outputBytes: rep.outputBytes,
    rawBytes: rep.rawBytes, spillSize: rep.rawBytes, tokens: 0, costUsd: 0,
  })
})
