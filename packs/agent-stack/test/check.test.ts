// `cyto-install --check` tests: exit 0 only when 100% clean, 2 on any leak, 1 on any other refusal. All on throwaway copies.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SAMPLES, cleanupTmp, copyStack, mkTmp } from './helpers.ts'

after(cleanupTmp)
const BIN = join(import.meta.dirname, '../bin/cyto-install.ts')
const home = mkTmp('cyto-home-')
const run = (...args: string[]) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' } })
const append = (file: string, s: string) => writeFileSync(file, readFileSync(file, 'utf8') + s)
const SKILL = (root: string, n = 'correct') => join(root, 'skills', n, 'SKILL.md')

// ---- --check ----
test('--check passes on the shipped stack with exit 0', () => {
  const r = run('--check')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /boot: \d+ B of 2048/)
  assert.match(r.stdout, /brands: 2 checked/)
  assert.match(r.stdout, /skills: 21 checked .* 15 leak checks/)
  assert.match(r.stdout, /packets: 10 checked .* 15 leak checks/)
  assert.match(r.stdout, /check: clean/)
})
test('--check exits 2 on an email inside a skill', () => {
  const root = copyStack()
  append(SKILL(root), `\nContact ${SAMPLES.email}\n`)
  const r = run('--check', '--root', root)
  assert.equal(r.status, 2)
  assert.match(r.stderr, /LEAK skills\/correct\/SKILL\.md: privacy: email\/email/)
  assert.ok(!r.stderr.includes(SAMPLES.email), 'the leak must be redacted')
})
test('--check exits 2 on a personal absolute path inside a skill', () => {
  const root = copyStack()
  append(SKILL(root, 'code-search'), '\nSee /Users/someone/project\n')
  const r = run('--check', '--root', root)
  assert.equal(r.status, 2)
  assert.match(r.stderr, /abs-path/)
})
test('--check exits 2 on a secret inside the boot file', () => {
  const root = copyStack()
  append(join(root, 'AGENTS.stack.md'), `\n${SAMPLES.github}\n`)
  assert.equal(run('--check', '--root', root).status, 2)
})
test('--check exits 2 on a leak inside a client brand.json', () => {
  const root = copyStack()
  const f = join(root, 'clients/acme/brand.json')
  const b = JSON.parse(readFileSync(f, 'utf8'))
  b.contact = `Reach ${SAMPLES.email}`
  writeFileSync(f, JSON.stringify(b))
  const r = run('--check', '--root', root)
  assert.equal(r.status, 2)
  assert.match(r.stderr, /LEAK clients\/acme\/brand\.json/)
})
test('--check exits 1 when the boot file reaches 2048 bytes', () => {
  const root = copyStack()
  append(join(root, 'AGENTS.stack.md'), 'x'.repeat(2048))
  const r = run('--check', '--root', root)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /budget is < 2048 B/)
})
test('--check exits 1 when a skill name does not match its directory', () => {
  const root = copyStack()
  writeFileSync(SKILL(root), readFileSync(SKILL(root), 'utf8').replace('name: correct', 'name: wrong'))
  const r = run('--check', '--root', root)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /must match its directory "correct"/)
})
test('--check exits 1 when a skill is 150 lines or more', () => {
  const root = copyStack()
  append(SKILL(root), 'filler\n'.repeat(100))
  assert.match(run('--check', '--root', root).stderr, /must be < 150/)
})
test('--check exits 1 when a skill directory lacks SKILL.md', () => {
  const root = copyStack()
  mkdirSync(join(root, 'skills', 'empty'))
  const r = run('--check', '--root', root)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /skills\/empty\/SKILL\.md: SKILL\.md missing/)
})
test('--check exits 1 on a brand that fails WCAG contrast', () => {
  const root = copyStack()
  const f = join(root, 'clients/siso/brand.json')
  const b = JSON.parse(readFileSync(f, 'utf8'))
  b.colors.light.fg = b.colors.light.bg
  writeFileSync(f, JSON.stringify(b))
  const r = run('--check', '--root', root)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /contrast/)
})
test('--check exits 1 when a brand slug differs from its directory', () => {
  const root = copyStack()
  const f = join(root, 'clients/acme/brand.json')
  writeFileSync(f, readFileSync(f, 'utf8').replace('"slug": "acme"', '"slug": "other"'))
  assert.equal(run('--check', '--root', root).status, 1)
})
test('--check reports a leak (2) ahead of a plain failure (1) when both exist', () => {
  const root = copyStack()
  append(join(root, 'AGENTS.stack.md'), 'x'.repeat(2048))
  append(SKILL(root), `\n${SAMPLES.aws}\n`)
  assert.equal(run('--check', '--root', root).status, 2)
})

