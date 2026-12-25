// Deterministic tests for bin/siso-adopt.ts (flags, dry-run, check, apply, idempotency, preservation, conflicts).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_INSTALL_DIR, POINTER_END, POINTER_START, normalizeInstallDir, normalizeProjectName, pointerBlock } from '../src/adopt.ts'
import { ROOT } from '../src/brand.ts'
import { RECEIPT, sourceFiles } from '../src/install.ts'
import { SAMPLES, cleanupTmp, copyStack, mkTmp } from './helpers.ts'

after(cleanupTmp)

const BIN = join(import.meta.dirname, '../bin/siso-adopt.ts')
const HOME = mkTmp('adopt-home-')
const FILES = sourceFiles(ROOT).length
const KIT_OPEN = "<!-- siso-kit: from here to the end mark is the kit's, written by sync -->"
const KIT_CLOSE = '<!-- siso-kit: end -->'

const run = (args: string[]) =>
  spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME, TZ: 'UTC', SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' },
  })

test('package.json registers siso-adopt and CLI validates flags and exit codes', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.bin['siso-adopt'], 'bin/siso-adopt.ts')
  const help = run(['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /^usage: siso-adopt/)
  assert.ok(help.stdout.includes('[--root <dir>] [--creator-hashes <file>]'))
  assert.equal(run(['--unknown']).status, 1)
  assert.equal(run(['--check', '--dry-run']).status, 1)
  assert.equal(run(['--check', '--force']).status, 1)
  assert.equal(run(['--mode', 'hardlink']).status, 1)
  assert.equal(run(['--role', 'invalid']).status, 1)
  assert.equal(run(['--name', 'BAD_NAME']).status, 1)
  for (const bad of ['', '.', '..', '../escape', '/abs/path', 'a\\b']) assert.throws(() => normalizeInstallDir(bad))
  assert.equal(normalizeInstallDir('.siso/portable/'), '.siso/portable')
  assert.equal(normalizeProjectName('/tmp/My_App.v2'), 'my-app-v2')
  assert.equal(normalizeProjectName('/tmp/123-demo'), 'app-123-demo')
})

test('--dry-run plans portable stack and AGENTS.md without creating target or writing files', () => {
  const target = join(mkTmp(), 'new-project')
  const r = run(['--target', target, '--dry-run', '--json'])
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'dry-run')
  assert.equal(out.stack.status, 'create')
  assert.equal(out.stack.counts.create, FILES)
  assert.equal(out.agentsMd.status, 'create')
  assert.equal(out.kit.status, 'skipped')
  assert.equal(existsSync(target), false)
})

test('apply installs portable stack + AGENTS.md pointer, --check passes, and re-run is idempotent', () => {
  const target = mkTmp()
  const first = run(['--target', target, '--json'])
  assert.equal(first.status, 0, first.stderr)
  const firstOut = JSON.parse(first.stdout)
  assert.equal(firstOut.stack.status, 'created')
  assert.equal(firstOut.agentsMd.status, 'created')
  assert.equal(firstOut.kit.status, 'skipped')
  assert.equal(firstOut.stack.receipt, RECEIPT)

  const receiptPath = join(target, DEFAULT_INSTALL_DIR, RECEIPT)
  const agentsPath = join(target, 'AGENTS.md')
  const receiptBefore = readFileSync(receiptPath, 'utf8')
  const agentsBefore = readFileSync(agentsPath, 'utf8')
  assert.equal(agentsBefore, `${pointerBlock(DEFAULT_INSTALL_DIR)}\n`)
  assert.equal(JSON.parse(run(['--target', target, '--check', '--json']).stdout).ok, true)

  const second = JSON.parse(run(['--target', target, '--json']).stdout)
  assert.equal(second.stack.status, 'unchanged')
  assert.equal(second.agentsMd.status, 'unchanged')
  assert.equal(readFileSync(receiptPath, 'utf8'), receiptBefore)
  assert.equal(readFileSync(agentsPath, 'utf8'), agentsBefore)
})

test('symlink install passes --check without repeating --mode symlink', () => {
  const target = mkTmp()
  assert.equal(run(['--target', target, '--mode', 'symlink']).status, 0)
  assert.ok(lstatSync(join(target, DEFAULT_INSTALL_DIR, 'AGENTS.stack.md')).isSymbolicLink())
  const checked = run(['--target', target, '--check', '--json'])
  assert.equal(checked.status, 0, checked.stderr)
  const out = JSON.parse(checked.stdout)
  assert.equal(out.installMode, 'symlink')
  const explicit = run(['--target', target, '--check', '--mode', 'copy', '--json'])
  assert.equal(explicit.status, 1)
  assert.equal(JSON.parse(explicit.stdout).installMode, 'copy')
  assert.equal(out.stack.status, 'unchanged')
})

test('drift in installed skill or AGENTS.md pointer fails --check and heals on apply', () => {
  const target = mkTmp()
  assert.equal(run(['--target', target]).status, 0)
  const skillPath = join(target, DEFAULT_INSTALL_DIR, 'skills/correct/SKILL.md')
  const origSkill = readFileSync(skillPath, 'utf8')
  writeFileSync(skillPath, origSkill + '\nedited\n')
  const skillDrift = run(['--target', target, '--check', '--json'])
  assert.equal(skillDrift.status, 1)
  assert.ok(JSON.parse(skillDrift.stdout).issues.some((i: { path: string }) => i.path.endsWith('skills/correct/SKILL.md')))
  writeFileSync(skillPath, origSkill)

  writeFileSync(join(target, 'AGENTS.md'), `${POINTER_START}\nstale line\n${POINTER_END}\n`)
  const mdDrift = run(['--target', target, '--check', '--json'])
  assert.equal(mdDrift.status, 1)
  assert.equal(JSON.parse(mdDrift.stdout).agentsMd.status, 'drift')
  assert.equal(run(['--target', target]).status, 0)
  assert.equal(run(['--target', target, '--check']).status, 0)
})

test('existing AGENTS.md prose, unrelated files, and manual pointers are preserved cleanly', () => {
  const t1 = mkTmp()
  writeFileSync(join(t1, 'AGENTS.md'), '# My App\n\nKeep this rule intact.\n')
  writeFileSync(join(t1, 'notes.txt'), 'do not touch\n')
  assert.equal(run(['--target', t1]).status, 0)
  assert.equal(readFileSync(join(t1, 'AGENTS.md'), 'utf8'), `# My App\n\nKeep this rule intact.\n\n${pointerBlock(DEFAULT_INSTALL_DIR)}\n`)
  assert.equal(readFileSync(join(t1, 'notes.txt'), 'utf8'), 'do not touch\n')
  assert.equal(run(['--target', t1, '--install-dir', '.agents']).status, 0)
  assert.equal(readFileSync(join(t1, 'AGENTS.md'), 'utf8'), `# My App\n\nKeep this rule intact.\n\n${pointerBlock('.agents')}\n`)

  const t2 = mkTmp()
  const manual = '# Existing\n\nSee .siso/portable/AGENTS.stack.md for workflows.\n'
  writeFileSync(join(t2, 'AGENTS.md'), manual)
  const r2 = run(['--target', t2, '--json'])
  assert.equal(r2.status, 0, r2.stderr)
  assert.equal(JSON.parse(r2.stdout).agentsMd.status, 'unchanged')
  assert.equal(readFileSync(join(t2, 'AGENTS.md'), 'utf8'), manual)
  assert.equal(run(['--target', t2, '--check']).status, 0)
})

test('conflicts, symlinks, kit-owned AGENTS.md, and source leaks refuse before writing anything', () => {
  const t1 = mkTmp()
  writeFileSync(join(t1, 'AGENTS.md'), `${POINTER_START}\n${POINTER_START}\n${POINTER_END}\n`)
  assert.equal(run(['--target', t1]).status, 1)
  assert.equal(existsSync(join(t1, DEFAULT_INSTALL_DIR)), false)

  const t2 = mkTmp()
  writeFileSync(join(t2, 'AGENTS.md'), `${KIT_OPEN}\n${pointerBlock(DEFAULT_INSTALL_DIR)}\n${KIT_CLOSE}\n`)
  assert.equal(run(['--target', t2]).status, 1)
  assert.equal(existsSync(join(t2, DEFAULT_INSTALL_DIR)), false)

  const t3 = mkTmp()
  writeFileSync(join(t3, 'AGENTS.md'), '# Kit-owned\n')
  writeFileSync(join(t3, 'kit.lock'), JSON.stringify({ schema: 'siso.kit-lock/2', params: { name: 'demo', role: 'client' }, files: {} }))
  const r3 = run(['--target', t3, '--json'])
  assert.equal(r3.status, 1)
  assert.equal(JSON.parse(r3.stdout).agentsMd.status, 'conflict')
  assert.equal(existsSync(join(t3, DEFAULT_INSTALL_DIR)), false)
  assert.equal(readFileSync(join(t3, 'AGENTS.md'), 'utf8'), '# Kit-owned\n')

  const t4 = mkTmp(), outside = join(mkTmp(), 'real.md')
  writeFileSync(outside, 'outside\n')
  symlinkSync(outside, join(t4, 'AGENTS.md'))
  assert.equal(run(['--target', t4]).status, 1)
  assert.equal(existsSync(join(t4, DEFAULT_INSTALL_DIR)), false)
  assert.equal(readFileSync(outside, 'utf8'), 'outside\n')

  const t5 = mkTmp()
  mkdirSync(join(t5, DEFAULT_INSTALL_DIR), { recursive: true })
  writeFileSync(join(t5, DEFAULT_INSTALL_DIR, 'AGENTS.stack.md'), 'local\n')
  assert.equal(run(['--target', t5]).status, 1)
  assert.equal(existsSync(join(t5, 'AGENTS.md')), false)

  const badRoot = copyStack(), skill = join(badRoot, 'skills/correct/SKILL.md')
  writeFileSync(skill, readFileSync(skill, 'utf8') + `\n${SAMPLES.sk}\n`)
  const t6 = join(mkTmp(), 'dest')
  assert.equal(run(['--root', badRoot, '--target', t6]).status, 2)
  assert.equal(existsSync(t6), false)
  assert.deepEqual(readdirSync(HOME), [])
})
