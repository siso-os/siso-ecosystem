import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { sha256 } from '../contract/contract.api.ts'
import { main as ossCheck } from '../../bin/siso-oss-check.ts'
import { checkSqlSafety, PoolDaemon } from '../db/index.ts'
import { findFactIndexBin } from '../testloop/index.ts'
import { nativeTools, resolveNativeBinary } from './native-bin.api.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'native-bin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { SISO_NATIVE_BIN_DIR: root }
  const tool = 'siso-leak-scan'
  const cached = join(root, `${tool}-${process.platform}-${process.arch}`)
  const release = join(root, 'crates', tool, 'target/release')
  mkdirSync(release, { recursive: true })
  const local = join(release, tool)
  const binary = join(root, 'fake')
  const options = { repoRoot: root, env }
  return { root, cached, local, binary, options }
}
const executable = (path: string, body = 'exit 0'): void => writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 })

test('native resolution prioritizes explicit paths, disable, cache, local build, then absence', (t) => {
  const { cached, local, binary, options } = fixture(t)
  const lookup = (env: NodeJS.ProcessEnv = {}) => resolveNativeBinary('siso-leak-scan', { ...options, env: { ...options.env, ...env } })
  assert.equal(lookup(), null)
  executable(local)
  assert.equal(lookup(), local)
  executable(cached)
  assert.equal(lookup(), cached)
  assert.equal(lookup({ SISO_NATIVE_OFF: '1' }), null)
  const env = { SISO_NATIVE_OFF: '1', SISO_LEAK_SCAN_BIN: binary }
  assert.throws(() => lookup(env), /ENOENT/)
  writeFileSync(binary, 'exit 0', { mode: 0o600 })
  assert.throws(() => lookup(env), /EACCES/)
  assert.equal(resolveNativeBinary('siso-leak-scan', { binary: local, env }), local)
  assert.equal(lookup({ ...env, SISO_LEAK_SCAN_BIN: local }), local)
})

test('a Cargo build is found where Cargo puts it: the shared target for a workspace member, its own for any other crate', (t) => {
  const { root, options } = fixture(t)
  const manifest = fs.readFileSync(join(import.meta.dirname, '../../crates/Cargo.toml'), 'utf8')
  const list = (key: string) => [...(new RegExp(`^${key} = \\[([^\\]]*)\\]`, 'm').exec(manifest)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? '')
  const members = list('members')
  assert.deepEqual([...members, ...list('exclude')].toSorted(), [...nativeTools].toSorted())
  for (const tool of nativeTools) {
    const dir = join(root, 'crates', members.includes(tool) ? '' : tool, 'target/release')
    mkdirSync(dir, { recursive: true })
    executable(join(dir, tool))
    assert.equal(resolveNativeBinary(tool, options), join(dir, tool))
  }
})

test('siso-test finds siso-fact-index where this resolver does', (t) => {
  const { root, options } = fixture(t)
  const tool = 'siso-fact-index'
  const crateDir = join(root, 'crates', tool)
  mkdirSync(join(crateDir, 'target/release'), { recursive: true })
  writeFileSync(join(crateDir, 'Cargo.toml'), '')
  const both = () => [resolveNativeBinary(tool, options), findFactIndexBin(join(root, 'other'), { crateDir, env: options.env })]
  assert.deepEqual(both(), [null, null])
  for (const path of [join(crateDir, 'target/release', tool), join(root, `${tool}-${process.platform}-${process.arch}`)]) {
    executable(path)
    assert.deepEqual(both(), [path, path])
  }
})

test('pinned bytes are read once per stamp, and same-length tampering or changed policy fails closed', (t) => {
  const { cached, root, options } = fixture(t)
  executable(cached)
  const manifest = join(root, 'checksums.sha256')
  const pin = sha256(fs.readFileSync(cached))
  writeFileSync(manifest, `${pin}  ${basename(cached)}\n`)
  const read = t.mock.method(fs, 'readFileSync')
  syncBuiltinESMExports()
  try {
    const reads = () => read.mock.calls.filter((call) => call.arguments[0] === cached).length
    const lookup = () => resolveNativeBinary('siso-leak-scan', options)
    assert.equal(lookup(), cached)
    assert.equal(lookup(), cached)
    assert.equal(reads(), 1)
    assert.throws(() => resolveNativeBinary('siso-leak-scan', { ...options, expectedSha256: sha256('other') }), /SHA-256/)
    executable(cached, 'exit 1')
    assert.throws(lookup, /SHA-256/)
    assert.equal(reads(), 2)
    writeFileSync(manifest, `${pin}  unrelated\n`)
    assert.throws(lookup, /checksums/)
  } finally { read.mock.restore(); syncBuiltinESMExports() }
})

test('OSS auto delegates, preserves both renderings, and rejects corrupt reports, exits and unsupported flags', (t) => {
  const { root, binary } = fixture(t)
  const dir = join(root, 'tree')
  mkdirSync(dir)
  const run = (...args: string[]) => {
    const output: string[] = []
    const status = ossCheck([dir, ...args], { out: (line) => output.push(line), err: () => undefined },
      { SISO_LEAK_SCAN_BIN: binary, SISO_OSS_CHECK_ENGINE: 'auto' })
    return { status, stdout: output.join('\n') }
  }
  const reference = run('--engine', 'js', '--json')
  assert.equal(reference.status, 1)
  const fake = (body: string, status: number) => executable(binary, `[ "$1" = --tree ] || exit 2\ncat <<'JSON'\n${body}\nJSON\nexit ${status}`)
  fake(reference.stdout, 1)
  assert.equal(run('--json').stdout, reference.stdout)
  assert.equal(run('--engine', 'native').stdout, run('--engine', 'js').stdout)
  fake(reference.stdout, 0)
  assert.equal(run().status, 2)
  fake(reference.stdout.replace('"line": 0', '"line": -1'), 1)
  assert.equal(run().status, 2)
  fake('{}', 0)
  assert.equal(run().status, 2)
  fake('broken', 1)
  assert.equal(run().status, 2)
  fake(reference.stdout, 2)
  assert.equal(run().status, 2)
  assert.equal(run('--content-only').status, 0)
  assert.equal(run('--content-only', '--engine', 'native').status, 2)
  rmSync(binary)
  assert.equal(run('--engine', 'native').status, 2)
})

test('static SQL forwards guard options and accepts only complete, consistent native findings', (t) => {
  const { root, binary } = fixture(t)
  const file = 'migrations/001.sql'
  mkdirSync(join(root, 'migrations'))
  writeFileSync(join(root, file), 'TRUNCATE items;')
  const check = () => checkSqlSafety({ repo: root, staticOnly: true, nativeBinary: binary, additive: true, requireRls: true,
    protectedTables: ['items'], rlsExempt: ['other'] })
  const finding = { tool: 'guard', file, line: 1, rule: 'truncate', message: 'unsafe' }
  const report = { files: 1, statements: 1, catalog: { tables: [] }, elapsed_ms: 0.1, findings: [finding], allowed: [{ ...finding, reason: 'fixture' }] }
  const fake = (data: unknown, status: number) => executable(binary,
    `[ "$*" = "--additive --require-rls --protected-tables items --rls-exempt other -- ${file}" ] || exit 2\necho '${JSON.stringify(data)}'\nexit ${status}`)
  fake(report, 1)
  assert.deepEqual(check(), { ok: false, exit: 1, filesChecked: 1, statements: 1, problems: [], findings: report.findings, allowed: report.allowed })
  fake(report, 0)
  assert.equal(check().exit, 2)
  for (const bad of [{ files: 0 }, { findings: [] }, { findings: [{ ...finding, line: -1 }] }, { allowed: [finding] }, { catalog: { tables: [{}] } }]) {
    fake({ ...report, ...bad }, 1)
    assert.equal(check().exit, 2)
  }
  fake({ ...report, findings: [] }, 0)
  assert.equal(check().exit, 0)
  executable(binary, 'echo broken')
  assert.equal(check().exit, 2)
  executable(binary, 'exit 3')
  assert.equal(check().exit, 2)
})

test('JS guard checks RLS across files when native discovery is disabled', (t) => {
  const { root } = fixture(t)
  const env = { SISO_NATIVE_OFF: '1' }
  const dir = join(root, 'migrations')
  mkdirSync(dir)
  writeFileSync(join(dir, '001.sql'), 'CREATE TABLE a(i int); CREATE TABLE b(i int);')
  const options = { repo: root, staticOnly: true, requireRls: true, rlsExempt: ['b'], env }
  assert.deepEqual(checkSqlSafety(options).findings.map((f) => f.rule), ['MISSING_RLS_ENABLE'])
  writeFileSync(join(dir, '002.sql'), 'ALTER TABLE public.a ENABLE ROW LEVEL SECURITY;')
  assert.equal(checkSqlSafety(options).exit, 0)
  assert.equal(checkSqlSafety({ ...options, engine: 'native' }).exit, 2)
})

test('pool refuses a malformed native clone receipt before starting a postmaster', async (t) => {
  const { root, binary } = fixture(t)
  executable(join(root, 'initdb'), 'mkdir -p "$2"')
  executable(binary, `[ "$1" = clone-dir ] || exit 2
mkdir "$3" && touch "$3/PG_VERSION"
echo '{"mode":"copy","files":1,"bytes":10,"elapsed_ms":-1}'`)
  await assert.rejects(PoolDaemon.start({ stateDir: root, pgBin: root, nativeBinary: binary, idleMs: 5000, ringSize: 1, maxClusters: 1 }),
    /invalid siso-pg-proxy clone-dir report/)
})

test('hydrate-native checks every cached executable against a mandatory manifest', (t) => {
  const { root } = fixture(t)
  const check = () => spawnSync(process.execPath, [
    join(import.meta.dirname, '../../bin/siso.ts'), 'hydrate-native', '--check', '--dir', root,
  ], { encoding: 'utf8' })
  assert.equal(check().status, 1)
  assert.equal(nativeTools.length, 11)
  const pins = nativeTools.map(tool => {
    const name = `${tool}-${process.platform}-${process.arch}`
    executable(join(root, name))
    return sha256('#!/bin/sh\nexit 0\n') + '  ' + name
  })
  assert.equal(check().status, 1)
  writeFileSync(join(root, 'checksums.sha256'), pins.join('\n'))
  assert.equal(check().status, 0)
  executable(join(root, `siso-fast-cas-${process.platform}-${process.arch}`), 'exit 1')
  const corrupt = check()
  assert.equal(corrupt.status, 1)
  assert.match(corrupt.stderr, /SHA-256 mismatch for siso-fast-cas/)
})
