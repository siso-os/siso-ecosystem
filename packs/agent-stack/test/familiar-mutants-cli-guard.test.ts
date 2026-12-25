// The snapshot, guard-check and exec commands.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { main } from '../bin/siso-familiar.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'
import { mkTmp } from './helpers.ts'

function capture<T>(fn: () => T): { code: T; out: string; err: string } {
  const o = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr)
  let out = '', err = ''
  process.stdout.write = (s: string) => { out += s; return true }
  process.stderr.write = (s: string) => { err += s; return true }
  const log = console.log, error = console.error
  console.log = (s: unknown) => { out += `${String(s)}\n` }
  console.error = (s: unknown) => { err += `${String(s)}\n` }
  try { return { code: fn(), out, err } } finally { process.stdout.write = o; process.stderr.write = e; console.log = log; console.error = error }
}

const run = (...argv: string[]) => capture(() => main(argv))
const json = (...argv: string[]) => { const r = run(...argv, '--json'); return { ...r, body: JSON.parse(r.out) } }
const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
const tmp = () => mkTmp('siso-cli-')
const git = (root: string, ...args: string[]) => {
  const r = spawnSync('git', ['-C', root, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}

const repo = (files: Record<string, string> = { 'src/a.ts': 'one\n' }) => {
  const root = tmp()
  for (const [rel, text] of Object.entries(files)) put(root, rel, text)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'chore: init')
  return root
}

const snapshotOf = (root: string) => {
  const file = join(tmp(), 'deep/snap.json')
  assert.equal(run('snapshot', root, '--out', file).code, 0)
  return file
}

test('guard-check: clean, then every violation source', () => {
  const root = repo({ 'src/a.ts': 'one\ntwo\n', 'AGENTS.md': '# rules\n', 'test/a.test.ts': 'x\n', 'old name.ts': 'k\n' })
  const snap = snapshotOf(root)
  const guard = (...argv: string[]) => json('guard-check', root, '--snapshot', snap, ...argv)
  const clean = guard()
  assert.deepEqual([clean.code, clean.body], [0, { ok: true, changedFiles: [], acceptedNewTests: [], diffLoc: 0, violations: [] }])
  assert.deepEqual(run('guard-check', root, '--snapshot', snap), { code: 0, out: 'guard-check: CLEAN\n', err: '' })

  put(root, 'src/a.ts', 'one\nTWO\nthree\n')
  put(root, 'test/new dir.test.ts', 'assert(1)\n')
  git(root, 'mv', 'old name.ts', 'new name.ts')
  const changed = guard('--changed', 'zz/declared.ts', '--changed', '..', '--changed', 'src')
  assert.deepEqual(changed.body.changedFiles, ['..', 'new name.ts', 'old name.ts', 'src', 'src/a.ts', 'test/new dir.test.ts', 'zz/declared.ts'].concat(
    changed.body.changedFiles.filter((f: string) => f.includes('=>'))).toSorted())
  assert.equal(changed.body.diffLoc, 3)
  assert.deepEqual(changed.body.acceptedNewTests, ['test/new dir.test.ts'])
  assert.deepEqual(changed.body.violations.map((v: { path: string }) => v.path), ['..'])

  put(root, 'AGENTS.md', '# rules\nmore\n')
  put(root, 'docs/CLAUDE.md', 'new\n')
  put(root, 'src/bad.ts', 'git reset --hard\n')
  const bad = guard('--author', 'gpt', '--judge', 'codex')
  assert.equal(bad.code, 1)
  assert.equal(bad.body.ok, false)
  assert.deepEqual(bad.body.violations.map((v: { code: string; path: string }) => [v.code, v.path]), [
    ['SAME_VENDOR_JUDGE', '.familiar/policy.json'], ['CONTEXT_BLOAT_UNRECEIPTED', 'AGENTS.md'], ['CONTEXT_BLOAT_UNRECEIPTED', 'docs/CLAUDE.md'],
    ['MISEVOLUTION_UNSAFE', 'src/bad.ts'],
  ])
  assert.match(bad.body.violations[1].detail, /\(8B -> 13B\)/)
  assert.match(bad.body.violations[2].detail, /\(0B -> 4B\)/)
  const receipt = join(tmp(), 'receipt.json')
  writeFileSync(receipt, '{"schema":"x"}')
  assert.equal(guard('--receipt', receipt).body.violations[0].code, 'EVAL_RECEIPT_INVALID')
  assert.equal(guard('--receipt', `${receipt}.none`).body.violations[0].code, 'CONTEXT_BLOAT_UNRECEIPTED')
  const plain = run('guard-check', root, '--snapshot', snap)
  assert.equal(plain.code, 1)
  assert.equal(plain.out, 'guard-check: REFUSED (3 violation(s))\n')
  assert.ok(plain.err.startsWith('FAIL [CONTEXT_BLOAT_UNRECEIPTED] AGENTS.md: additive context edit (8B -> 13B)'))
})

test('guard-check enforces the diff budgets and the policy frozen paths', () => {
  const policy = { ...defaultFamiliarPolicy(), maxDiffFiles: 2, maxDiffLoc: 2, frozenPaths: ['src/locked.ts'], allowNewTests: false }
  const root = repo({ 'a.ts': '1\n', '.familiar/policy.json': JSON.stringify(policy) })
  const snap = snapshotOf(root)
  put(root, 'a.ts', '2\n')
  put(root, 'b.ts', '1\n')
  const guard = () => json('guard-check', root, '--snapshot', snap).body.violations
  assert.deepEqual(guard(), [])
  put(root, 'a.ts', '2\n3\n')
  put(root, 'src/locked.ts', 'x\n')
  put(root, 'test/n.test.ts', 'assert(1)\n')
  const found = guard()
  assert.deepEqual(found.filter((v: { code: string }) => v.code === 'DIFF_BUDGET_EXCEEDED').map((v: { detail: string }) => v.detail),
    ['4 changed files exceeds cap 2', '3 changed LOC exceeds cap 2'])
  assert.deepEqual(found.filter((v: { code: string }) => v.code !== 'DIFF_BUDGET_EXCEEDED').map((v: { path: string }) => v.path),
    ['src/locked.ts', 'test/n.test.ts'])
})

test('guard-check and exec refuse a missing snapshot; a corrupt one fails loudly', () => {
  const root = repo()
  const gone = join(root, 'no.json')
  const g = json('guard-check', root, '--snapshot', gone)
  assert.deepEqual([g.code, g.body], [1, { ok: false, violations: [{ code: 'SELF_GUARD_TAMPER', path: gone, detail: 'snapshot file missing' }] }])
  assert.deepEqual(run('guard-check', root, '--snapshot', gone), { code: 1, out: '', err: `REFUSED: snapshot missing: ${gone}\n` })
  const e = run('exec', root, '--json', '--snapshot', gone, '--scratch', tmp(), '--', 'true')
  assert.deepEqual([e.code, JSON.parse(e.out)], [1, { ok: false, exitCode: 1, error: `snapshot missing: ${gone}` }])
  assert.equal(run('exec', root, '--snapshot', gone, '--scratch', tmp(), '--', 'true').err, `REFUSED: snapshot missing: ${gone}\n`)
  put(root, 'corrupt.json', '{}')
  const c = json('guard-check', root, '--snapshot', join(root, 'corrupt.json'))
  assert.deepEqual([c.code, c.body], [1, { ok: false, error: 'oracle snapshot needs files, gitMeta and frozenPatterns' }])
  assert.equal(run('guard-check', root, '--snapshot', join(root, 'corrupt.json')).err, 'FAIL: oracle snapshot needs files, gitMeta and frozenPatterns\n')
})

test('exec runs the command after -- and relays its streams and status', () => {
  const root = repo()
  const snap = snapshotOf(root)
  const exec = (script: string, ...extra: string[]) =>
    run('exec', root, '--snapshot', snap, '--scratch', tmp(), '--allow-host-fallback', ...extra, '--', 'sh', '-c', script)
  const ok = exec('echo hello; echo warn >&2')
  assert.equal(ok.code, 0, ok.err)
  assert.equal(ok.out, 'hello\n')
  assert.ok(ok.err.endsWith('warn\n'))
  assert.equal(exec('exit 3').code, 1)
  assert.equal(exec('true').out, '')
  const j = JSON.parse(exec('echo hi', '--json').out)
  assert.deepEqual([j.ok, j.exitCode, j.stdout], [true, 0, 'hi\n'])
})
