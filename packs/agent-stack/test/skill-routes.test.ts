// A fresh install must be usable starting at the boot file, with a single opt-in path to each guide.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { runCheck, exitFor } from '../src/check.ts'
import { cleanupTmp, copyStack, mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

after(cleanupTmp)
const hub = 'skills/bedrock-hub/SKILL.md'
const boot = 'AGENTS.stack.md'
const guide = 'packets/playbook-fleet-velocity/SKILL.md'
const edit = (root: string, relative: string, mutate: (s: string) => string) => {
  const file = join(root, relative)
  const before = readFileSync(file, 'utf8')
  const after = mutate(before)
  assert.notEqual(before, after, 'the planted fault must change a real guide')
  writeFileSync(file, after)
}
const install = (root: string, target: string) => spawnSync(process.execPath,
  [join(import.meta.dirname, '../bin/cyto-install.ts'), '--root', root, '--target', target],
  { encoding: 'utf8', env: { ...process.env, HOME: mkTmp(), SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' } })

test('the copy installation is navigable without the source checkout', () => {
  const target = join(mkTmp(), 'copy')
  const r = install(ROOT, target)
  assert.equal(r.status, 0, r.stderr)
  mkdirSync(join(target, 'bin'))
  writeFileSync(join(target, 'bin', 'local.ts'), '// unrelated host command')
  const report = runCheck(target)
  assert.deepEqual(report.issues, [])
  const entries = [...readFileSync(join(target, boot), 'utf8').matchAll(/^\d+\. `([^`]+)`/gm)]
  assert.equal(entries.length, report.skills)
  for (const [, name] of entries) {
    const body = readFileSync(join(target, 'skills', must(name), 'SKILL.md'), 'utf8')
    assert.ok(body.includes('name: ' + name))
  }
  const topics = [...readFileSync(join(target, hub), 'utf8').matchAll(/`(packets\/[a-z0-9-]+\/SKILL\.md)`/g)]
  assert.equal(topics.length, report.packets)
  for (const [, path] of topics) assert.ok(readFileSync(join(target, must(path)), 'utf8').includes('## Done means'))
})
test('a stale packet link stops a real install before any file is written', () => {
  const root = copyStack(), target = join(mkTmp(), 'copy')
  edit(root, hub, s => s.replace(guide, 'packets/stale/SKILL.md'))
  const r = install(root, target)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /bedrock-hub.*packet/)
  assert.equal(existsSync(target), false)
})
test('removing a packet directory cannot produce a clean check', () => {
  const root = copyStack()
  renameSync(join(root, 'packets/infra-gcp-spot'), join(root, 'moved'))
  assert.equal(exitFor(runCheck(root)), 1)
})
test('a partial distribution cannot hide a missing guide by also removing its link', () => {
  const root = copyStack(), target = join(mkTmp(), 'copy')
  renameSync(join(root, 'packets/playbook-fleet-velocity'), join(root, 'moved'))
  edit(root, hub, s => s.split('\n').filter(line => !line.includes(guide)).join('\n'))
  const r = install(root, target)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /missing.*playbook-fleet-velocity/)
  assert.equal(existsSync(target), false)
})
test('a valid command split across lines stays valid while a stale boot command blocks installation', () => {
  const root = copyStack(), target = join(mkTmp(), 'copy')
  edit(root, boot, s => s + '\nRun `node\n  ./bin/cyto-install.ts --check`.\n')
  assert.equal(exitFor(runCheck(root)), 0)
  edit(root, boot, s => s.replace('./bin/cyto-install.ts', './bin/retired.ts'))
  const r = install(root, target)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /AGENTS.stack.md.*line \d+.*command/)
  assert.equal(existsSync(target), false)
})
for (const [description, file, mutate] of [
  ['duplicate boot entry', boot, (s: string) => s.replace('`correct`', '`code-search`')],
  ['duplicate packet entry', hub, (s: string) => s + '\n`' + guide + '`\n'],
  ['unlisted skill', boot, (s: string) => s.replace(/^\d+\. `code-search`.*$/m, '')],
  ['accidentally enabled packet', guide, (s: string) => s.replace('disable-model-invocation: true', 'disable-model-invocation: false')],
  ['disabled router', hub, (s: string) => s.replace('triggers:', 'disable-model-invocation: true\ntriggers:')],
  ['invented source command', guide, (s: string) => s + '\nRun `node bin/nonexistent.ts --check`.\n'],
  ['stale tool outside bin', hub, (s: string) => s + '\nRun `node tools/retired.ts submit`.\n'],
] as const) {
  test(description + ' fails closed', () => {
    const root = copyStack()
    edit(root, file, mutate)
    assert.equal(exitFor(runCheck(root)), 1)
  })
}

test('a nested portable install leaves personal and project catalogs unchanged across a second install', () => {
  const home = mkTmp()
  const project = join(home, 'example project')
  const portable = join(project, '.siso', 'portable')
  const local = join(project, '.codex', 'skills', 'correct')
  const personal = join(home, '.agents', 'skills', 'correct')
  const cli = join(import.meta.dirname, '../bin/siso-install.ts')
  const env = { ...process.env, HOME: home, SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' }
  for (const dir of [personal, local]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), goodLabel(dir))
  }
  writeFileSync(join(project, 'AGENTS.md'), 'Existing project guidance\n')
  for (const args of [['--target', portable], ['--target', portable], ['--check', '--root', portable]]) {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: project, encoding: 'utf8', env })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(join(project, 'AGENTS.md'), 'utf8'), 'Existing project guidance\n')
    for (const dir of [personal, local]) assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), goodLabel(dir))
    assert.equal(existsSync(join(project, '.agents')), false)
    assert.equal(existsSync(join(project, '.codex/skills/bedrock-hub')), false)
    for (const file of [boot, hub, guide, 'skills/correct/SKILL.md']) {
      assert.deepEqual(readFileSync(join(portable, file)), readFileSync(join(ROOT, file)))
    }
  }
  const result = runCheck(portable)
  assert.equal(result.skills, 21)
  assert.deepEqual(result.issues, [])
})

function goodLabel(dir: string): string {
  return `---\nname: correct\ndescription: Existing local guide.\n---\n${dir}\n`
}
