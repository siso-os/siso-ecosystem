// Exact reports and on-disk effects of atomic-write and its command.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAtomicWrite, type AtomicWriteOptions } from '../src/atomic-write.ts'
import { main as writeMain } from '../bin/siso-atomic-write.ts'
import { capture, timeless, tmp } from './rest-capture.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const head = { schema: 'siso.cast-abi/1', scriptId: 'siso-atomic-write', tokens: 0, costUsd: 0 }

test('a write, a dry run and a refusal each give the whole report', () => {
  const dir = tmp()
  const target = join(dir, 'sub/deeper/out.txt')
  const content = 'é\n\nb\r\n'
  const want = { ...head, ok: true, exitCode: 0, target, format: 'text', bytes: 7, rows: 2, sha256: sha(content) }
  assert.deepEqual(timeless(runAtomicWrite({ target, content, dryRun: true })), { ...want, written: false, dryRun: true })
  assert.equal(existsSync(join(dir, 'sub')), false)
  assert.deepEqual(timeless(runAtomicWrite({ target, content })), { ...want, written: true, dryRun: false })
  assert.equal(readFileSync(target, 'utf8'), content)
  assert.equal(statSync(target).mode & 0o777, 0o644 & ~process.umask())
  assert.deepEqual(timeless(runAtomicWrite({ target: '  ', content })), {
    ...head, ok: false, exitCode: 2, target: join(process.cwd(), '  '), format: 'text', written: false, dryRun: false, bytes: 0, rows: 0,
    sha256: null, error: 'missing --target',
  })
})

test('row and byte floors are exact for every format', () => {
  const target = join(tmp(), 't')
  const run = (o: Partial<AtomicWriteOptions>) => {
    const r = runAtomicWrite({ target, dryRun: true, ...o })
    return [r.ok, r.exitCode, r.rows, r.bytes, r.error]
  }
  assert.deepEqual(run({ content: '', minRows: -3, minBytes: -1 }), [true, 0, 0, 0, undefined])
  assert.deepEqual(run({ content: 'é', minBytes: 2 }), [true, 0, 1, 2, undefined])
  assert.deepEqual(run({ content: 'é', minBytes: 3 }), [false, 1, 0, 2, 'payload 2 B below --min-bytes 3'])
  assert.deepEqual(run({ content: 'a\nb', minRows: 2 }), [true, 0, 2, 3, undefined])
  assert.deepEqual(run({ content: 'a\nb', minRows: 3 }), [false, 1, 2, 3, 'row count 2 below --min-rows 3'])
  const json = (content: string, rows: number) => assert.deepEqual(run({ content, format: 'json' }), [true, 0, rows, content.length, undefined])
  json('[1,2,3]', 3)
  json('{"a":1,"b":2}', 2)
  json('[]', 0)
  json('null', 1)
  json('0', 1)
  json('"x"', 1)
  const bad = run({ content: '{', format: 'json' })
  assert.deepEqual(bad.slice(0, 4), [false, 1, 0, 1])
  assert.match(String(bad[4]), /^invalid JSON: ./)
  assert.deepEqual(run({ content: '1\r\n\n  \n2\n', format: 'jsonl' }), [true, 0, 2, 9, undefined])
  const line = run({ content: '1\n2\nx\n', format: 'jsonl' })
  assert.deepEqual(line.slice(0, 4), [false, 1, 2, 6])
  assert.match(String(line[4]), /^invalid JSONL line 3: ./)
})

test('a producer command is captured, and its failures are named', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'in'), 'from cwd')
  const target = join(dir, 'out')
  const run = (cmd: string[] | undefined, extra = {}) => runAtomicWrite({ target, cmd, ...extra })
  const fails = (cmd: string[] | undefined) => { const r = run(cmd); return [r.exitCode, r.error, r.written] }
  assert.deepEqual(fails(undefined), [2, 'provide content or -- <cmd...>', false])
  assert.deepEqual(fails([]), [2, 'provide content or -- <cmd...>', false])
  assert.deepEqual(fails(['siso-no-such-binary']), [2, 'producer failed to spawn: spawnSync siso-no-such-binary ENOENT', false])
  assert.deepEqual(fails(['node', '-e', 'process.stderr.write("  why  ");process.exit(7)']), [1, 'producer exited 7: why', false])
  assert.deepEqual(fails(['node', '-e', 'process.stderr.write("e".repeat(300));process.exit(1)']), [1, `producer exited 1: ${'e'.repeat(240)}`, false])
  assert.deepEqual(fails(['node', '-e', 'process.kill(process.pid,"SIGKILL")']), [1, 'producer exited 1: ', false])
  assert.equal(existsSync(target), false)
  assert.equal(run(['cat', 'in'], { cwd: dir }).written, true)
  assert.equal(readFileSync(target, 'utf8'), 'from cwd')
  assert.equal(run(['node', '-e', '']).bytes, 0)
})

test('a failed rename reports, keeps the counts and closes nothing twice', () => {
  const target = join(tmp(), 'is-a-folder')
  mkdirSync(join(target, 'child'), { recursive: true })
  const r = capture(() => runAtomicWrite({ target, content: 'a\nb' }))
  assert.equal(r.err, '')
  assert.deepEqual([r.value.ok, r.value.exitCode, r.value.written, r.value.bytes, r.value.rows, r.value.sha256], [false, 1, false, 3, 2, null])
  assert.match(r.value.error ?? '', /^atomic write failed: .*rename/)
})

test('atomic-write CLI: schema, flags, refusals and self-test', () => {
  const run = (argv: string[]) => capture(() => writeMain(argv))
  assert.deepEqual(JSON.parse(run(['--schema']).out), {
    schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'siso-atomic-write', title: 'Atomic Dataset Writer With Format and Row-Floor Guards',
    description: 'Captures producer output, validates JSON/JSONL/text and min-rows/min-bytes floors, and fsync+renames atomically without corrupting ' +
      'existing targets on failure.',
    tier: 'T0-cantrip', tokens: 0, costUsd: 0,
    exitCodes: { 0: 'written-or-dry-run-ok', 1: 'producer-or-validation-fail-target-untouched', 2: 'usage-error' },
    inputs: {
      target: { type: 'path', required: true, allowAbsolute: true, description: 'Destination file path' },
      format: { type: 'string', default: 'text', description: 'text | json | jsonl' },
      'min-rows': { type: 'integer', default: 0, description: 'Minimum parsed row/item count required' },
      'min-bytes': { type: 'integer', default: 0, description: 'Minimum UTF-8 byte length required' },
      'dry-run': { type: 'boolean', default: false, description: 'Validate without writing target' },
    },
  })
  const target = join(tmp(), 'o')
  const cmd = ['--', 'node', '-e', 'process.stdout.write("[1,2]")']
  const report = (flags: string[]) => { const r = run([...flags, ...cmd]); return { code: r.value, ...JSON.parse(r.out) } }
  for (const flags of [['--target', target, '--format', 'json', '--min-rows', '2', '--min-bytes', '5'],
    [`--target=${target}`, '--format=json', '--min-rows=2', '--json']]) {
    const rep = report(flags)
    assert.deepEqual([rep.code, rep.target, rep.format, rep.written, rep.rows, rep.bytes], [0, target, 'json', true, 2, 5], flags.join(' '))
    assert.equal(report([...flags, '--dry-run']).written, false)
  }
  for (const flags of [['--min-rows', '3'], ['--min-rows=3'], ['--min-bytes', '6'], ['--min-bytes=6']]) {
    assert.equal(report(['--target', target, '--format', 'json', ...flags]).code, 1, flags.join(' '))
  }
  for (const flag of ['--format', '--min-rows', '--min-bytes']) {
    const rep = report(['--target', target, flag])
    assert.deepEqual([rep.code, rep.format, rep.written], [0, 'text', true], flag)
  }
  assert.equal(report(['--target']).error, 'missing --target')
  assert.equal(report([]).error, 'missing --target')
  const unknown = run(['--wat'])
  assert.deepEqual([unknown.value, unknown.out, unknown.err], [2, '', 'siso-atomic-write: unknown arg --wat\n'])
  const format = run(['--target', target, '--format=yaml', ...cmd])
  assert.deepEqual([format.value, format.out, format.err], [2, '', 'siso-atomic-write: invalid --format yaml\n'])
  const self = run(['--self-test'])
  assert.equal(self.value, 0)
  assert.deepEqual(timeless(JSON.parse(self.out)), {
    schema: 'siso.cast-abi/1', ok: true, exitCode: 0, corruptRejected: true, floorRejected: true, targetPreserved: true, happyWritten: true,
    tokens: 0, costUsd: 0,
  })
})
