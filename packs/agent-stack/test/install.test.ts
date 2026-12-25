// Installer tests. Every install runs against a throwaway mkdtemp directory (HOME is pointed at one too), and all of
// them are removed afterwards. Nothing here reads or writes a real agent or config directory.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { RECEIPT, plan, sha256, sourceFiles } from '../src/install.ts'
import { SAMPLES, cleanupTmp, copyStack, mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

after(cleanupTmp)
const BIN = join(import.meta.dirname, '../bin/cyto-install.ts')
const home = mkTmp('cyto-home-')
const run = (...args: string[]) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' } })
const receipt = (dir: string) => JSON.parse(readFileSync(join(dir, RECEIPT), 'utf8'))
const append = (file: string, s: string) => writeFileSync(file, readFileSync(file, 'utf8') + s)
const SKILL = (root: string, n = 'correct') => join(root, 'skills', n, 'SKILL.md')

// Counted once, so a new skill changes the one pinned number in the copy-install test.
const FILES = sourceFiles(ROOT).length

// ---- usage ----
test('no arguments, an unknown flag, or --check with --target all exit 1', () => {
  assert.equal(run().status, 1)
  assert.equal(run('--bogus').status, 1)
  assert.equal(run('--check', '--target', mkTmp()).status, 1)
})
test('an unknown --mode exits 1 and writes nothing', () => {
  const t = join(mkTmp(), 'out')
  assert.equal(run('--target', t, '--mode', 'hardlink').status, 1)
  assert.ok(!existsSync(t))
})
test('--check refuses --dry-run and --force', () => {
  assert.equal(run('--check', '--dry-run').status, 1)
  assert.equal(run('--check', '--force').status, 1)
})

// ---- copy install ----
test('copy install writes the boot file, all twenty-one skills, and all ten packets, byte for byte', () => {
  const t = mkTmp()
  const r = run('--target', t)
  assert.equal(r.status, 0, r.stderr)
  const files = sourceFiles(ROOT)
  assert.equal(files.length, 32)
  for (const f of files) {
    const dest = join(t, ...f.rel.split('/'))
    assert.ok(lstatSync(dest).isFile() && !lstatSync(dest).isSymbolicLink(), f.rel)
    assert.equal(readFileSync(dest, 'utf8'), readFileSync(f.src, 'utf8'))
  }
})
test('the receipt lists every file with its SHA-256 and holds no absolute path or timestamp', () => {
  const t = mkTmp()
  run('--target', t)
  const raw = readFileSync(join(t, RECEIPT), 'utf8')
  const rec = JSON.parse(raw)
  assert.deepEqual(Object.keys(rec), ['schema', 'tool', 'version', 'mode', 'files'])
  assert.equal(rec.version, '1.3.0')
  assert.equal(rec.mode, 'copy')
  assert.equal(rec.files.length, FILES)
  for (const f of rec.files) assert.equal(f.sha256, sha256(readFileSync(join(t, ...f.path.split('/')))))
  assert.doesNotMatch(raw, /\/Users\/|\/home\/|tmp|var\/folders|20\d\d-\d\d-\d\d/)
})
test('install is idempotent: a second run changes nothing, receipt bytes included', () => {
  const t = mkTmp()
  run('--target', t)
  const before = readFileSync(join(t, RECEIPT), 'utf8')
  const r = run('--target', t)
  assert.equal(r.status, 0)
  assert.equal(r.stdout.match(/^unchanged /gm)?.length, FILES)
  assert.doesNotMatch(r.stdout, /^(create|update|overwrite)/m)
  assert.equal(readFileSync(join(t, RECEIPT), 'utf8'), before)
})
test('--dry-run plans every file and writes nothing, not even the target', () => {
  const t = join(mkTmp(), 'not-yet')
  const r = run('--target', t, '--dry-run')
  assert.equal(r.status, 0)
  assert.equal(r.stdout.match(/^create /gm)?.length, FILES)
  assert.match(r.stdout, new RegExp(`dry run: ${FILES} file\\(s\\) planned, nothing written`))
  assert.ok(!existsSync(t))
})
test('--dry-run on an installed target changes no bytes', () => {
  const t = mkTmp()
  run('--target', t)
  const snap = readdirSync(t, { recursive: true }).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join()
  assert.equal(run('--target', t, '--dry-run').status, 0)
  assert.equal(readdirSync(t, { recursive: true }).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(), snap)
})
test('an unmanaged file at a destination is refused, and nothing at all is written', () => {
  const t = mkTmp()
  writeFileSync(join(t, 'AGENTS.stack.md'), 'my own notes\n')
  const r = run('--target', t)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /conflict {2}AGENTS\.stack\.md \(unmanaged file\)/)
  assert.match(r.stderr, /re-run with --force/)
  assert.equal(readFileSync(join(t, 'AGENTS.stack.md'), 'utf8'), 'my own notes\n')
  assert.ok(!existsSync(join(t, 'skills')) && !existsSync(join(t, RECEIPT)))
})
test('--force overwrites an unmanaged file and records it in the receipt', () => {
  const t = mkTmp()
  writeFileSync(join(t, 'AGENTS.stack.md'), 'my own notes\n')
  const r = run('--target', t, '--force')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /overwrite AGENTS\.stack\.md/)
  assert.equal(readFileSync(join(t, 'AGENTS.stack.md'), 'utf8'), readFileSync(join(ROOT, 'AGENTS.stack.md'), 'utf8'))
  assert.equal(run('--target', t).status, 0)
})
test('a managed file the user later edited is a conflict, not silently replaced', () => {
  const t = mkTmp()
  run('--target', t)
  append(join(t, 'skills/correct/SKILL.md'), '\nmy local note\n')
  const r = run('--target', t)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /conflict {2}skills\/correct\/SKILL\.md \(edited since install\)/)
  assert.match(readFileSync(join(t, 'skills/correct/SKILL.md'), 'utf8'), /my local note/)
})
test('a managed, untouched file is updated when the source changes', () => {
  const root = copyStack(), t = mkTmp()
  assert.equal(run('--root', root, '--target', t).status, 0)
  append(SKILL(root), '\nA new line.\n')
  const r = run('--root', root, '--target', t)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /update\s+skills\/correct\/SKILL\.md \(source changed\)/)
  assert.equal(r.stdout.match(/^unchanged /gm)?.length, FILES - 1)
  assert.equal(receipt(t).files.find((f: { path: string }) => f.path === 'skills/correct/SKILL.md').sha256, sha256(readFileSync(SKILL(root))))
})
test('a directory in the way is blocked even with --force, and never removed', () => {
  const t = mkTmp()
  mkdirSync(join(t, 'AGENTS.stack.md'))
  const r = run('--target', t, '--force')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /blocked/)
  assert.ok(lstatSync(join(t, 'AGENTS.stack.md')).isDirectory())
})
test('files the stack does not own are left alone', () => {
  const t = mkTmp()
  mkdirSync(join(t, 'skills', 'mine'), { recursive: true })
  writeFileSync(join(t, 'skills', 'mine', 'SKILL.md'), 'mine\n')
  writeFileSync(join(t, 'unrelated.txt'), 'keep\n')
  assert.equal(run('--target', t).status, 0)
  assert.equal(readFileSync(join(t, 'skills/mine/SKILL.md'), 'utf8'), 'mine\n')
  assert.equal(readFileSync(join(t, 'unrelated.txt'), 'utf8'), 'keep\n')
  assert.ok(!receipt(t).files.some((f: { path: string }) => f.path.includes('mine')))
})

// ---- symlink install ----
test('symlink mode links each file to its source and writes a receipt with the same hashes', () => {
  const t = mkTmp()
  const r = run('--target', t, '--mode', 'symlink')
  assert.equal(r.status, 0, r.stderr)
  for (const f of sourceFiles(ROOT)) {
    const dest = join(t, ...f.rel.split('/'))
    assert.ok(lstatSync(dest).isSymbolicLink(), f.rel)
    assert.equal(readlinkSync(dest), f.src)
  }
  assert.equal(receipt(t).mode, 'symlink')
  assert.equal(run('--target', t, '--mode', 'symlink').stdout.match(/^unchanged /gm)?.length, FILES)
})
test('switching symlink to copy replaces the links and never writes through them into the source', () => {
  const root = copyStack(), t = mkTmp()
  run('--root', root, '--target', t, '--mode', 'symlink')
  const original = readFileSync(SKILL(root), 'utf8')
  const r = run('--root', root, '--target', t, '--mode', 'copy')
  assert.equal(r.status, 0, r.stderr)
  assert.ok(lstatSync(join(t, 'skills/correct/SKILL.md')).isFile() && !lstatSync(join(t, 'skills/correct/SKILL.md')).isSymbolicLink())
  assert.equal(readFileSync(SKILL(root), 'utf8'), original)
  assert.equal(receipt(t).mode, 'copy')
})
test('switching copy to symlink replaces untouched managed copies', () => {
  const t = mkTmp()
  run('--target', t)
  const r = run('--target', t, '--mode', 'symlink')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.match(/^update /gm)?.length, FILES)
  assert.ok(lstatSync(join(t, 'AGENTS.stack.md')).isSymbolicLink())
})
test('a foreign symlink at a destination is a conflict', () => {
  const t = mkTmp()
  writeFileSync(join(t, 'elsewhere.md'), 'x')
  symlinkTo(join(t, 'elsewhere.md'), join(t, 'AGENTS.stack.md'))
  const r = run('--target', t, '--mode', 'symlink')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /conflict {2}AGENTS\.stack\.md \(unmanaged symlink\)/)
})
const symlinkTo = (to: string, at: string) => symlinkSync(to, at)

// ---- guards ----
test('the installer refuses a target inside the stack source tree', () => {
  const r = run('--target', join(ROOT, 'out', 'nope'), '--dry-run')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /inside the stack source tree/)
  assert.ok(!existsSync(join(ROOT, 'out', 'nope')))
})
test('the installer refuses a target that is a file', () => {
  const f = join(mkTmp(), 'afile')
  writeFileSync(f, 'x')
  assert.match(run('--target', f).stderr, /not a directory/)
})
test('a leak in the stack stops the install with exit 2 before anything is written', () => {
  const root = copyStack(), t = join(mkTmp(), 'dest')
  append(SKILL(root), `\n${SAMPLES.sk}\n`)
  const r = run('--root', root, '--target', t)
  assert.equal(r.status, 2)
  assert.match(r.stderr, /nothing installed/)
  assert.ok(!existsSync(t))
})
test('the installer never touches HOME', () => {
  const t = mkTmp()
  run('--target', t)
  run('--check')
  assert.deepEqual(readdirSync(home), [])
})
test('plan() classifies create, unchanged and conflict directly', () => {
  const t = mkTmp()
  assert.ok(plan(ROOT, t, 'copy', false).every((a) => a.kind === 'create'))
  run('--target', t)
  assert.ok(plan(ROOT, t, 'copy', false).every((a) => a.kind === 'unchanged'))
  writeFileSync(join(t, 'AGENTS.stack.md'), 'edited')
  assert.equal(must(plan(ROOT, t, 'copy', false)[0]).kind, 'conflict')
  assert.equal(must(plan(ROOT, t, 'copy', true)[0]).kind, 'overwrite')
})
test('a corrupt receipt is ignored: existing differing files become conflicts', () => {
  const t = mkTmp()
  run('--target', t)
  writeFileSync(join(t, RECEIPT), '{not json')
  writeFileSync(join(t, 'AGENTS.stack.md'), 'edited')
  assert.equal(run('--target', t).status, 1)
})
