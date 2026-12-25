import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { preflightAutoGc, runSavescumRace } from '../src/savescum/savescum-race.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
}

function makeFixtureRepo(): string {
  const dir = mkTmp('siso-savescum-repo-')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: GIT_ENV, stdio: 'pipe' })
  git('init', '-b', 'main')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/math.mjs'), 'export function add(a, b) {\n  return a - b\n}\n')
  writeFileSync(join(dir, 'src/extra.mjs'), 'export const tag = "base"\n')
  writeFileSync(join(dir, 'verify.mjs'), [
    "import assert from 'node:assert/strict'",
    "import { add } from './src/math.mjs'",
    'assert.equal(add(2, 3), 5)',
    'assert.equal(add(10, 4), 14)',
  ].join('\n') + '\n')
  git('add', '-A')
  git('commit', '-m', 'base buggy repo')
  return dir
}

test('negative control: Patch A fails verifier, Patch B passes, Patch C conflicts with B via merge-tree, base checkout untouched', async () => {
  const repo = makeFixtureRepo()
  const baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const baseMath = readFileSync(join(repo, 'src/math.mjs'), 'utf8')

  const rep = await runSavescumRace({
    repoDir: repo,
    cantrip: ['node', 'verify.mjs'],
    patches: [
      { id: 'patch-A-syntax-fail', files: { 'src/math.mjs': 'export function add(a, b) { return (\n' } },
      { id: 'patch-B-valid', files: { 'src/math.mjs': 'export function add(a, b) {\n  return a + b\n}\n' } },
      { id: 'patch-C-conflicts-with-B', files: { 'src/math.mjs': 'export function add(a, b) {\n  return Number(a) + Number(b)\n}\n' } },
    ],
  })

  // Patch A eliminated by $0 verifier; B and C both pass verifier
  const byId = Object.fromEntries(rep.universeResults.map((u) => [u.id, u]))
  assert.equal(must(byId['patch-A-syntax-fail']).passed, false)
  assert.equal(must(byId['patch-B-valid']).passed, true)
  assert.equal(must(byId['patch-C-conflicts-with-B']).passed, true)

  // Zero-checkout git merge-tree catches the conflicting hunk on src/math.mjs
  assert.equal(rep.ok, false)
  assert.equal(rep.exitCode, 1)
  assert.equal(rep.winnerId, 'patch-B-valid')
  assert.deepEqual(rep.conflictPaths, ['src/math.mjs'])
  assert.equal(rep.tokens, 0)
  assert.equal(rep.costUsd, 0)
  if (process.platform === 'linux') assert.equal(rep.forkStrategy, 'linux-reflink-auto')

  // Base checkout MUST be 100% untouched (same HEAD, same file content, clean status)
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), baseHead)
  assert.equal(readFileSync(join(repo, 'src/math.mjs'), 'utf8'), baseMath)
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '')
})

test('clean merge-tree succeeds with exit 0 and mergedTreeOid when passing patches touch disjoint files', async () => {
  const repo = makeFixtureRepo()
  const rep = await runSavescumRace({
    repoDir: repo,
    cantrip: ['node', 'verify.mjs'],
    patches: [
      { id: 'patch-A-fail', files: { 'src/math.mjs': 'export function add() { return 0 }\n' } },
      { id: 'patch-B-fix', files: { 'src/math.mjs': 'export function add(a, b) {\n  return a + b\n}\n' } },
      { id: 'patch-D-disjoint', files: { 'src/math.mjs': 'export function add(a, b) {\n  return a + b\n}\n', 'src/extra.mjs': 'export const tag = "v2"\n' } },
    ],
  })
  assert.equal(rep.ok, true)
  assert.equal(rep.exitCode, 0)
  assert.equal(rep.winnerId, 'patch-B-fix')
  assert.match(rep.mergedTreeOid ?? '', /^[0-9a-f]{40}$/)
  assert.deepEqual(rep.conflictPaths, [])
  assert.equal(rep.tokens, 0)
})

test('preflightAutoGc packs loose objects when loose count >= threshold', () => {
  const repo = makeFixtureRepo()
  const before = preflightAutoGc(repo, 1)
  assert.ok(before.looseObjectsBefore >= 1)
  assert.equal(before.autoGcTriggered, true)
  const after = preflightAutoGc(repo, 50)
  assert.equal(after.looseObjectsBefore, 0)
  assert.equal(after.autoGcTriggered, false)
})

test('CLI emits strict JSON stdout, bin/apfs-clone.c exists, and invalid repo exits 2', () => {
  assert.equal(existsSync(join(ROOT, 'bin/apfs-clone.c')), true)
  const repo = makeFixtureRepo()
  const manifestPath = join(mkTmp('siso-sc-cli-'), 'patches.json')
  writeFileSync(manifestPath, JSON.stringify([
    { id: 'win', files: { 'src/math.mjs': 'export function add(a, b) { return a + b }\n' } },
  ]))
  const res = spawnSync(
    'node',
    [join(ROOT, 'src/savescum/savescum-race.ts'), '--repo', repo, '--patches', manifestPath, '--cantrip', 'node verify.mjs'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  const json = JSON.parse(res.stdout)
  assert.equal(json.ok, true)
  assert.equal(json.winnerId, 'win')
  assert.equal(json.tokens, 0)
  assert.equal(json.costUsd, 0)

  const bad = spawnSync(
    'node',
    [join(ROOT, 'src/savescum/savescum-race.ts'), '--repo', join(repo, 'missing'), '--patches', manifestPath, '--cantrip', 'node verify.mjs'],
    { encoding: 'utf8' },
  )
  assert.equal(bad.status, 2)
})

test('invalid race input returns a timed usage failure before forking', async () => {
  const result = await runSavescumRace({ repoDir: makeFixtureRepo(), cantrip: ['node'], patches: [] })
  assert.equal(result.exitCode, 2)
  assert.equal(result.ok, false)
  assert.ok(result.totalCriticalPathMs >= 0 && result.totalCriticalPathMs < performance.now())
  assert.deepEqual(result.universeResults, [])
})

test('each verifier sees its own sanitized directory and a failed apply never reaches verification', async () => {
  const verify = [
    'const expected = require("node:fs").readFileSync("expected", "utf8")',
    'require("node:assert/strict").equal(require("node:path").basename(process.cwd()), expected)',
  ].join('\n')
  const result = await runSavescumRace({
    repoDir: makeFixtureRepo(), cantrip: [process.execPath, '-e', verify],
    patches: [
      { id: '', files: { expected: '0-u0' } },
      { id: 'Fix_1', files: { expected: '1-Fix_1' } },
      { id: '!!!', files: { expected: '2--' } },
      { id: 'broken', patchText: 'not a patch' },
    ],
  })
  assert.deepEqual(result.universeResults.map((r) => [r.id, r.passed]), [['', true], ['Fix_1', true], ['!!!', true], ['broken', false]])
  const failed = must(result.universeResults[3])
  assert.match(failed.error ?? '', /^git apply failed:/)
  assert.deepEqual([failed.exitCode, failed.verifyMs, failed.commitSha], [1, 0, null])
})

test('macOS checks execute permission before invoking the clone helper', async (t) => {
  const repoDir = makeFixtureRepo()
  const helper = join(mkTmp('siso-clone-'), 'apfs-clone')
  writeFileSync(helper, 'not executable', { mode: 0o644 })
  const platform = must(Object.getOwnPropertyDescriptor(process, 'platform'))
  const exists = fs.existsSync, access = fs.accessSync
  const isHelper = (path: fs.PathLike) => path === join(ROOT, 'bin/apfs-clone')
  const present = t.mock.method(fs, 'existsSync', (path: fs.PathLike) => exists(isHelper(path) ? helper : path))
  const permissions = t.mock.method(fs, 'accessSync', (path: fs.PathLike, mode?: number) => access(isHelper(path) ? helper : path, mode))
  syncBuiltinESMExports()
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const result = await runSavescumRace({ repoDir, cantrip: [process.execPath, '--version'], patches: [{ id: 'copy', files: {} }] })
    assert.equal(result.ok, true)
    assert.notEqual(result.forkStrategy, 'apfs-clonefile2')
    const checked = must(permissions.mock.calls.find((c) => isHelper(c.arguments[0])))
    assert.equal(checked.arguments[1], fs.constants.X_OK)
    assert.ok(checked.error)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    present.mock.restore()
    permissions.mock.restore()
    syncBuiltinESMExports()
  }
})
