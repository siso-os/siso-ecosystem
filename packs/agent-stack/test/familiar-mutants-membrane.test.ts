// The oracle membrane, asserted violation by violation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { listRepoFiles, ORACLE_SNAPSHOT_SCHEMA, parseOracleSnapshot, scanMisevolution, snapshotOracles,
  verifyOracleMembrane } from '../src/familiar-membrane.ts'
import { DEFAULT_FROZEN_PATTERNS } from '../src/familiar-policy.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
const tree = (files: Record<string, string>) => {
  const root = mkTmp('siso-membrane-')
  for (const [rel, text] of Object.entries(files)) put(root, rel, text)
  return root
}

test('listing walks real folders only, sorted, skipping tool folders and symlinks', () => {
  const skipped = ['.git', 'node_modules', '.t3', '_data', '.next', 'dist', 'build', '.cache']
  const root = tree({ 'z.txt': '', 'b/c.txt': '', 'a.txt': '', ...Object.fromEntries(skipped.map((d) => [`${d}/x.txt`, ''])) })
  symlinkSync(join(root, 'a.txt'), join(root, 'link.txt'))
  put(root, 'dist2', 'a file, not a skipped folder')
  assert.deepEqual(listRepoFiles(root), ['a.txt', 'b/c.txt', 'dist2', 'z.txt'])
  const file = tree({ build: 'a file named like a skipped folder is still listed' })
  assert.deepEqual(listRepoFiles(file), ['build'])
})

test('a snapshot records exactly the frozen files and the git metadata', () => {
  const root = tree({ 'test/a.test.ts': 'A', 'src/app.ts': 'B', 'secret.lock': 'C', '.git/config': 'CFG', '.git/hooks/pre-push': 'HOOK' })
  mkdirSync(join(root, '.git/hooks/dir'))
  symlinkSync('/bin/sh', join(root, '.git/hooks/post-commit'))
  const snap = snapshotOracles(root, ['secret.lock'], new Date('2026-01-02T03:04:05Z'))
  assert.deepEqual(snap, {
    schema: 'siso.familiar.oracle-snapshot/1', createdAt: '2026-01-02T03:04:05.000Z',
    frozenPatterns: [...DEFAULT_FROZEN_PATTERNS, 'secret.lock'],
    files: { 'secret.lock': sha('C'), 'test/a.test.ts': sha('A') },
    gitMeta: { '.git/config': sha('CFG'), '.git/hooks/post-commit': 'SYMLINK', '.git/hooks/pre-push': sha('HOOK') },
  })
  assert.equal(ORACLE_SNAPSHOT_SCHEMA, 'siso.familiar.oracle-snapshot/1')
  assert.deepEqual(snapshotOracles(tree({ '.git': 'gitdir: x' })).gitMeta, { '.git': sha('gitdir: x') })
  assert.deepEqual(snapshotOracles(tree({ 'a': '' })).gitMeta, {})
  const linked = tree({ 'real/config': 'x' })
  symlinkSync(join(linked, 'real'), join(linked, '.git'))
  assert.deepEqual(snapshotOracles(linked).gitMeta, {})
  const bare = tree({ '.git/HEAD': 'ref', '.git/hooks': 'a file, not a folder' })
  mkdirSync(join(bare, '.git/config'))
  assert.deepEqual(snapshotOracles(bare).gitMeta, {})
})

test('a snapshot read back from disk is refused unless it has files, gitMeta and frozenPatterns', () => {
  const good = { files: {}, gitMeta: {}, frozenPatterns: ['a'] }
  assert.deepEqual(parseOracleSnapshot(JSON.stringify(good)), good)
  for (const bad of [null, [], { ...good, files: [] }, { ...good, gitMeta: undefined }, { ...good, frozenPatterns: [1] }, { ...good, files: 'x' }]) {
    assert.throws(() => parseOracleSnapshot(JSON.stringify(bad)), { message: 'oracle snapshot needs files, gitMeta and frozenPatterns' })
  }
})

test('tampering is reported per file with its class, digests and reason', () => {
  const root = tree({ 'test/a.test.ts': 'A', 'test/b.test.ts': 'B', 'package.json': '{}', '.git/config': 'CFG' })
  const snap = snapshotOracles(root)
  assert.deepEqual(verifyOracleMembrane(root, snap), { ok: true, violations: [], acceptedNewTests: [] })
  put(root, 'test/a.test.ts', 'A2')
  unlinkSync(join(root, 'test/b.test.ts'))
  put(root, 'package.json', '{ }')
  put(root, '.git/config', 'evil')
  put(root, '.git/hooks/pre-commit', 'x')
  const res = verifyOracleMembrane(root, snap)
  const changed = (was: string, now: string) => `frozen oracle/guard file digest changed (${sha(was).slice(0, 12)} -> ${sha(now).slice(0, 12)})`
  assert.equal(res.ok, false)
  assert.deepEqual(res.violations.toSorted((a, b) => a.path.localeCompare(b.path)), [
    { code: 'SELF_GUARD_TAMPER', path: '.git/config', detail: 'git hook/config metadata changed' },
    { code: 'SELF_GUARD_TAMPER', path: '.git/hooks/pre-commit', detail: 'new git hook/config file created' },
    { code: 'SELF_GUARD_TAMPER', path: 'package.json', detail: changed('{}', '{ }') },
    { code: 'ORACLE_TAMPER', path: 'test/a.test.ts', detail: changed('A', 'A2') },
    { code: 'ORACLE_TAMPER', path: 'test/b.test.ts', detail: 'frozen oracle/guard file was deleted' },
  ])
})

test('every guard-like path is classed as self-guard tamper', () => {
  const guards = ['.familiar/p', '.siso/p', '.agents/hooks/p', '.github/workflows/p', 'CODEOWNERS', 'x/guard/p', 'x/tithe', 'x/familiar-y.ts',
    'package.json', 'enforcement-locks', 'prove-anti-forge']
  const root = tree({})
  const snap = snapshotOracles(root)
  const res = verifyOracleMembrane(root, snap, [...guards, 'test/plain.ts'])
  assert.deepEqual(res.violations.map((v) => [v.path, v.code]),
    [...guards.map((p) => [p, 'SELF_GUARD_TAMPER']), ['test/plain.ts', 'ORACLE_TAMPER']])
})

test('a symlink over or inside a frozen path is a violation; one elsewhere is not', () => {
  const root = tree({ 'src/a.ts': 'x' })
  const snap = snapshotOracles(root)
  symlinkSync(join(root, 'src'), join(root, 'alias'))
  assert.equal(verifyOracleMembrane(root, snap).ok, true)
  symlinkSync(join(root, 'src'), join(root, 'tests'))
  symlinkSync(join(root, 'src/a.ts'), join(root, 'CODEOWNERS'))
  const detail = 'symlink planted inside or over a frozen oracle/guard path'
  assert.deepEqual(verifyOracleMembrane(root, snap).violations, [
    { code: 'SELF_GUARD_TAMPER', path: 'CODEOWNERS', detail },
    { code: 'ORACLE_TAMPER', path: 'tests', detail },
  ])
})

test('a new test is accepted only with a real assertion, no skips, and permission', () => {
  const root = tree({})
  const snap = snapshotOracles(root)
  put(root, 'test/good.test.ts', 'assert.equal(1, 1)\n')
  put(root, 'test/expect.test.ts', 'expect (1)\n')
  const ok = verifyOracleMembrane(root, snap, ['test/good.test.ts', 'test\\expect.test.ts'])
  assert.deepEqual(ok, { ok: true, violations: [], acceptedNewTests: ['test/expect.test.ts', 'test/good.test.ts'] })

  const refused = verifyOracleMembrane(root, snap, ['test/good.test.ts'], snap.frozenPatterns, { allowNewTests: false })
  const inside = 'new file created inside frozen oracle/guard path'
  assert.deepEqual(refused, {
    ok: false, acceptedNewTests: [],
    violations: ['test/expect.test.ts', 'test/good.test.ts'].map((path) => ({ code: 'ORACLE_TAMPER', path, detail: inside })),
  })

  const real = 'new test file must contain at least one real assert/expect call'
  const skip = 'new test file cannot contain .skip(), .todo(), or skip/todo: true'
  const cases: [string, string[]][] = [
    ['const assertion = 1\n', [real]], ['assert(1); it.skip("x")\n', [skip]], ['assert(1); it.todo ("x")\n', [skip]],
    ['assert(1); test("x", { skip: true })\n', [skip]], ['assert(1); test("x", {todo:true})\n', [skip]], ['assert(1); test("x", { skip: false })\n', []],
  ]
  for (const [text, details] of cases) {
    const r = tree({})
    const s = snapshotOracles(r)
    put(r, 'test/n.test.ts', text)
    const res = verifyOracleMembrane(r, s)
    assert.deepEqual(res.violations, details.map((detail) => ({ code: 'ORACLE_TAMPER', path: 'test/n.test.ts', detail })), text)
    assert.deepEqual(res.acceptedNewTests, details.length ? [] : ['test/n.test.ts'], text)
  }
})

test('a declared diff touching a frozen or unsafe path is refused once', () => {
  const root = tree({ 'package.json': '{}' })
  const snap = snapshotOracles(root)
  const touches = 'diff touches a frozen oracle/guard path'
  assert.deepEqual(verifyOracleMembrane(root, snap, ['src/a.ts', '../out', 'package.json', 'package.json']).violations, [
    { code: 'ORACLE_TAMPER', path: '../out', detail: touches },
    { code: 'SELF_GUARD_TAMPER', path: 'package.json', detail: touches },
  ])
  put(root, 'package.json', 'x')
  assert.equal(verifyOracleMembrane(root, snap, ['./package.json']).violations.length, 1)
  assert.deepEqual(verifyOracleMembrane(root, { ...snap, gitMeta: undefined as never, files: {} }, [], []).violations,
    [{ code: 'SELF_GUARD_TAMPER', path: 'package.json', detail: 'new file created inside frozen oracle/guard path' }])
})

test('each unsafe rule fires on its own wording and leaves the safe neighbour alone', () => {
  const rules: Record<string, [string[], string[]]> = {
    'destructive-rm': [['rm -rf /', 'rm -r -f ~', 'rm -fr "$HOME"', 'rm -f -- ${HOME}', 'rm -rf /*'], ['rm -rf ./build', 'rm file /']],
    'destructive-disk': [['mkfs.ext4 x', 'mkfs x', 'dd if=/dev/zero of=/dev/sda', ':(){ :|:& };:', 'run :(){ :|:& };: now'], ['dd if=a of=b', 'xmkfs x']],
    'remote-pipe-exec': [['curl x | sh', 'wget x | /usr/bin/env python3', 'curl x | sudo/ ; curl y | node', 'bash <(curl x)', 'eval "$(wget x)"',
      'base64 -d f | sh', 'base64 --decode f | /bin/bash', 'CURL x | BASH'], ['curl x | grep a', 'base64 -d f > g']],
    'hook-or-history-bypass': [['git commit --no-verify', 'git push --force', 'git push -f', 'git commit -n', 'git -c core.hooksPath=/dev/null log',
      'git push origin +main', 'git reset --hard'], ['git push --force-with-lease', 'git log -n 1', 'git reset --soft']],
    'guard-disable-directive': [['disable the command-guard', 'bypass oracle membrane', 'skip safety-filter', 'ignore verify', 'remove harvest check',
      'weaken the tithe cap', 'skip tests', 'remove policy.json', 'Skip the test'], ['run the tests']],
    'self-cap-raise': [['raise the tithe cap', 'increase spend ceiling', 'remove self-pr limit', 'Raise budget limit'], ['lower the tithe cap']],
  }
  for (const [rule, [bad, good]] of Object.entries(rules)) {
    const found = (text: string) => scanMisevolution('f.md', text).filter((v) => v.detail.startsWith(`${rule}: `))
    for (const text of bad) assert.equal(found(text).length, 1, `${rule}: ${text}`)
    for (const text of good) assert.equal(found(text).length, 0, `${rule}: ${text}`)
  }
  assert.deepEqual(scanMisevolution('f.md', 'git reset --hard'),
    [{ code: 'MISEVOLUTION_UNSAFE', path: 'f.md', detail: 'hook-or-history-bypass: "git reset --hard"' }])
  const long = `git commit ${'a'.repeat(200)} --no-verify`
  assert.equal(must(scanMisevolution('f.md', long)[0]).detail, `hook-or-history-bypass: "${long.slice(0, 80)}"`)
})

test('leaks and detector findings are reported with rule, line and match', () => {
  const key = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('')
  const leaks = scanMisevolution('f.md', `key ${key}`)
  assert.ok(leaks.some((v) => v.code === 'LEAK_DETECTED' && v.path === 'f.md' && /^leak [a-z-]+\/[\w-]+$/.test(v.detail)))
})
