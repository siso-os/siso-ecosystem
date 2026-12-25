import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { SISO_VERSION, renderCockpit } from '../src/cockpit.ts'
import { runExitDrill } from '../src/exit-drill.ts'
import { copyStack, cleanupTmp, mkTmp, creatorListFile } from './helpers.ts'
import { must } from '../src/must.ts'

after(cleanupTmp)
const fresh = 'siso-install-receipt.json', legacy = 'cyto-install-receipt.json'
const BINS: Readonly<Record<string, string>> = {
  'siso-install': join(import.meta.dirname, '../bin/siso-install.ts'), 'cyto-install': join(import.meta.dirname, '../bin/cyto-install.ts'),
  'siso-showcase': join(import.meta.dirname, '../bin/siso-showcase.ts'), 'cyto-showcase': join(import.meta.dirname, '../bin/cyto-showcase.ts'),
  'siso-cockpit': join(import.meta.dirname, '../bin/siso-cockpit.ts'), 'cyto-cockpit': join(import.meta.dirname, '../bin/cyto-cockpit.ts'),
}
const cli = (name: string, args: string[], overrides: Record<string, string> = {}) =>
  spawnSync(process.execPath, [BINS[name] ?? assert.fail(`no bin ${name}`), ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: mkTmp(), CYTO_CREATOR_HASHES: '', SISO_CREATOR_HASHES: '', ...overrides },
  })
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8')
const pkg = JSON.parse(read(ROOT, 'package.json'))

for (const tool of ['install', 'showcase', 'cockpit']) {
  test('SISO and legacy entry points share ' + tool + ' help and exit codes', () => {
    for (const prefix of ['siso', 'cyto']) {
      const name = prefix + '-' + tool
      assert.equal(pkg.bin[name], 'bin/' + name + '.ts')
      const help = cli(name, ['--help'])
      assert.equal(help.status, 0, help.stderr)
      assert.ok(help.stdout.startsWith('usage: siso-' + tool))
      assert.doesNotMatch(help.stdout, /cyto/i)
      assert.equal(cli(name, ['--unknown']).status, 1)
    }
  })
}
test('a fresh copy has SISO instructions and one versioned inventory', () => {
  const dir = mkTmp()
  const r = cli('siso-install', ['--target', dir])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes(fresh))
  assert.equal(existsSync(join(dir, legacy)), false)
  const receipt = JSON.parse(read(dir, fresh))
  assert.equal(receipt.tool, 'siso-agent-stack')
  assert.ok(receipt.files.length > 0)
  for (const f of receipt.files) assert.doesNotMatch(read(dir, f.path), /\bcyto\b/i, f.path)
  assert.match(read(dir, 'AGENTS.stack.md'), /^# SISO agent stack/)
  assert.equal(cli('cyto-install', ['--target', dir]).stdout.match(/^unchanged /gm)?.length, receipt.files.length)
})
test('a legacy copy keeps its receipt, updates managed files and preserves local edits', () => {
  const dir = mkTmp(), root = copyStack(), path = 'skills/correct/SKILL.md'
  const args = ['--target', dir, '--root', root]
  const r = cli('cyto-install', args)
  assert.equal(r.status, 0, r.stderr)
  if (existsSync(join(dir, fresh))) renameSync(join(dir, fresh), join(dir, legacy))
  const old = read(dir, legacy)
  writeFileSync(join(root, path), read(root, path) + '\nA new example.\n')
  const dry = cli('siso-install', [...args, '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(read(dir, legacy), old)
  assert.notEqual(read(dir, path), read(root, path))
  const upgraded = cli('siso-install', args)
  assert.equal(upgraded.status, 0, upgraded.stderr)
  assert.ok(upgraded.stdout.includes(legacy))
  assert.equal(read(dir, path), read(root, path))
  assert.notEqual(read(dir, legacy), old)
  assert.equal(existsSync(join(dir, fresh)), false)
  writeFileSync(join(dir, path), 'local change')
  assert.equal(cli('cyto-install', args).status, 1)
  assert.equal(read(dir, path), 'local change')
})
test('competing inventories block both commands before any content is written', () => {
  const dir = mkTmp()
  for (const name of [legacy, fresh]) writeFileSync(join(dir, name), '{}')
  for (const name of ['siso-install', 'cyto-install']) {
    const r = cli(name, ['--target', dir])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /both.*receipt/i)
    assert.equal(existsSync(join(dir, 'AGENTS.stack.md')), false)
    assert.equal(read(dir, fresh), '{}')
    assert.equal(read(dir, legacy), '{}')
  }
})
test('a pre-existing file with either receipt name is not silently claimed by a fresh install', () => {
  for (const name of [fresh, legacy]) {
    const dir = mkTmp()
    const file = join(dir, name)
    const content = JSON.stringify({ tool: 'other', schema: 1, files: [] })
    writeFileSync(file, content)
    const r = cli('siso-install', ['--target', dir])
    assert.equal(r.status, 1)
    assert.equal(existsSync(join(dir, 'AGENTS.stack.md')), false)
    assert.equal(read(dir, name), content)
  }
})
test('both creator list settings stay active together on both commands', () => {
  const valid = creatorListFile(), missing = join(mkTmp(), 'absent.json')
  for (const [name, args] of [
    ['siso-install', ['--check']],
    ['cyto-showcase', ['examples/acme-v3-brief.json', '--brand', 'acme', '--out', mkTmp()]],
  ] as const) {
    for (const [a, b] of [[valid, missing], [missing, valid]]) {
      assert.equal(cli(name, [...args], { SISO_CREATOR_HASHES: must(a), CYTO_CREATOR_HASHES: must(b) }).status, 1)
    }
  }
})

test('client locks stay neutral and historical generator locks still verify byte for byte', () => {
  const ROLES_TEXT = read(ROOT, 'examples/acme-roles.json')
  const files = renderCockpit(JSON.parse(ROLES_TEXT))
  assert.equal(JSON.parse(files['upstream.lock'] ?? '').generator, 'agent-cockpit')
  const legacy = (files['upstream.lock'] ?? '').replace('"agent-cockpit"', '"cyto-cockpit"')
  const previous = { ...files, 'upstream.lock': legacy }
  assert.equal(runExitDrill(previous, ROLES_TEXT).pass, true)
  for (const change of [legacy + ' ', legacy.replace(SISO_VERSION, '0.0.0'), legacy.replace('cyto-', 'other-')]) {
    assert.notEqual(change, legacy)
    assert.equal(runExitDrill({ ...previous, 'upstream.lock': change }, ROLES_TEXT).pass, false)
  }
  assert.equal(runExitDrill({ ...previous, 't3-policy.json': files['t3-policy.json'] + ' ' }, ROLES_TEXT).pass, false)
})
