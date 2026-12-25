// The adopt planners and the siso-kit bridge, result by result.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkNoSymlinkPath, isKitRole, normalizeInstallDir, normalizeProjectName, planAgentsMd, pointerBlock, POINTER_END, POINTER_START, PROJECT_NAME_RE,
    readKitLockState, writeAtomic, type KitLockState,
} from '../src/adopt-agents.ts'
import { DEFAULT_INSTALL_DIR } from '../src/adopt.ts'
import { capture, tmp } from './rest-capture.ts'

const put = (dir: string, name: string, text: string) => { writeFileSync(join(dir, name), text); return dir }

test('project names and install folders are normalised or refused', () => {
  for (const [dir, name] of [['/x/My App!', 'my-app'], ['/x/--a--', 'a'], ['/x/9lives', 'app-9lives'], ['/x/___', 'app'], [`/x/${'a'.repeat(63)}-b`,
    'a'.repeat(63)],
    [`/x/${'b'.repeat(70)}`, 'b'.repeat(64)]] as const) assert.equal(normalizeProjectName(dir), name, dir)
  assert.deepEqual([PROJECT_NAME_RE.test('a'.repeat(64)), PROJECT_NAME_RE.test('a'.repeat(65)), PROJECT_NAME_RE.test('1a'), PROJECT_NAME_RE.test('a_')],
    [true, false, false, false])
  assert.deepEqual([isKitRole('pack'), isKitRole('boss')], [true, false])
  assert.equal(normalizeInstallDir('a/b//'), 'a/b')
  const hint = `: use a relative subpath such as ${DEFAULT_INSTALL_DIR}`
  for (const bad of ['', 'a\\b', 'a\0b']) assert.throws(() => normalizeInstallDir(bad), { message: `invalid --install-dir "${bad}"` })
  assert.throws(() => normalizeInstallDir('/abs'), { message: '--install-dir must be relative to --target' })
  for (const bad of ['.', '..', 'a/../b', 'a/./b', 'a//b']) assert.throws(() => normalizeInstallDir(bad), { message: `invalid --install-dir "${bad}"${hint}` })
  assert.equal(pointerBlock('p/q'), `${POINTER_START}\nUse the project guides at \`p/q/AGENTS.stack.md\` for project-specific workflows.\n${POINTER_END}`)
})

test('kit.lock is read into its three states', () => {
  const dir = tmp()
  const state = (text: string) => readKitLockState(put(dir, 'kit.lock', text))
  const invalid = { present: true, guide: 'invalid' }
  assert.deepEqual(readKitLockState(dir), { present: false })
  for (const text of ['{', '{}', '{"params":null}', '{"params":"x"}']) assert.deepEqual(state(text), invalid, text)
  assert.deepEqual(state('{"params":{}}'), { present: true, guide: 'kit' })
  assert.deepEqual(state('{"params":{"guide":"own","skills":["a"]},"bedrockRef":"abc"}'), { present: true, guide: 'own', skills: ['a'], bedrockRef: 'abc' })
  assert.deepEqual(state('{"params":{"skills":[1]},"bedrockRef":5}'), { present: true, guide: 'kit' })
  const folder = tmp()
  mkdirSync(join(folder, 'kit.lock'))
  assert.deepEqual(readKitLockState(folder), invalid)
})

test('a symlink or a file in the install path blocks it', () => {
  const dir = tmp()
  assert.equal(checkNoSymlinkPath(join(dir, 'absent'), 'a/b'), null)
  assert.equal(checkNoSymlinkPath(dir, 'a/b'), null)
  put(dir, 'f', '')
  assert.equal(checkNoSymlinkPath(join(dir, 'f'), 'a'), `target ${join(dir, 'f')} exists and is not a directory`)
  assert.equal(checkNoSymlinkPath(dir, 'f/b'), 'f/b: path component "f" exists and is not a directory')
  mkdirSync(join(dir, 'real/sub'), { recursive: true })
  symlinkSync(join(dir, 'real'), join(dir, 'link'))
  assert.equal(checkNoSymlinkPath(dir, 'link/sub'), 'link/sub: path component "link" is a symlink')
  assert.equal(checkNoSymlinkPath(dir, 'real/sub'), null)
})

test('AGENTS.md is planned case by case', () => {
  const rel = 'p', pointer = 'p/AGENTS.stack.md', block = pointerBlock(rel)
  const open = "<!-- siso-kit: from here to the end mark is the kit's, written by sync -->", close = '<!-- siso-kit: end -->'
  const none: KitLockState = { present: false }
  const step = (status: string, note?: string) => ({ status, path: 'AGENTS.md', pointer, ...(note ? { note } : {}) })
  const failed = (status: string, why: string) => ({ step: step(status, why), issue: { step: 'agents-md', kind: status, path: 'AGENTS.md', message: why } })
  const dir = tmp()
  assert.deepEqual(planAgentsMd(dir, rel, 'check', none), failed('missing', `AGENTS.md is missing (expected pointer to ${pointer})`))
  assert.deepEqual(planAgentsMd(dir, rel, 'apply', none), { step: step('create'), writeContent: `${block}\n` })
  const plan = (text: string, mode: 'apply' | 'check' = 'apply', lock: KitLockState = none) => planAgentsMd(put(tmp(), 'AGENTS.md', text), rel, mode, lock)
  const appended = step('update', 'appending marker block')
  assert.deepEqual(plan('  \n'), { step: appended, writeContent: `${block}\n` })
  assert.deepEqual(plan('# mine\n\n\n'), { step: appended, writeContent: `# mine\n\n${block}\n` })
  assert.deepEqual(plan('# mine\n', 'check'), failed('missing', `AGENTS.md lacks pointer to ${pointer}`))
  assert.deepEqual(plan(`see ${pointer}`, 'check'), { step: step('unchanged', 'existing manual pointer preserved') })
  assert.deepEqual(plan(`a\n${block}\nb`, 'check'), { step: step('unchanged') })
  const old = `a\n${POINTER_START}\nold\n${POINTER_END}\nb`
  assert.deepEqual(plan(old), { step: step('update', 'updating marker block only'), writeContent: `a\n${block}\nb` })
  assert.deepEqual(plan(old, 'check'), failed('drift', `AGENTS.md pointer block drifts from ${pointer}`))
  const unmatched = failed('conflict', 'AGENTS.md has duplicate or unmatched siso-agent-stack markers')
  for (const text of [POINTER_START, POINTER_END, `${block}\n${block}`, `${block}\n${POINTER_END}`, `${POINTER_START}\n${block}`]) {
    assert.deepEqual(plan(text), unmatched, text)
  }
  assert.deepEqual(plan(`${POINTER_END}\n${POINTER_START}`), failed('conflict', 'AGENTS.md has reversed siso-agent-stack markers'))
  const inside = failed('conflict', 'siso-agent-stack markers sit inside the siso-kit managed section')
  assert.deepEqual(plan(`${open}\n${block}\n${close}`), inside)
  assert.deepEqual(plan(`${block}\n${open}\nx\n${close}`), { step: step('unchanged') })
  assert.deepEqual(plan(`${open}\nx\n${close}\n${block}`), { step: step('unchanged') })
  assert.deepEqual(plan(`${open}\n${pointer}\n${close}\n`).step, appended)
  const owned: KitLockState = { present: true, guide: 'kit' }
  assert.deepEqual(plan('x', 'apply', owned),
    failed('conflict', 'AGENTS.md is wholly owned by siso-kit (kit.lock lacks params.guide: "own"); leaving it unchanged'))
  assert.deepEqual(plan('x', 'apply', { present: true, guide: 'own' }).step, appended)
  const folder = tmp()
  mkdirSync(join(folder, 'AGENTS.md'))
  assert.deepEqual(planAgentsMd(folder, rel, 'apply', none), failed('blocked', 'AGENTS.md is not a regular file'))
  const linked = put(tmp(), 'real', '')
  symlinkSync(join(linked, 'real'), join(linked, 'AGENTS.md'))
  assert.deepEqual(planAgentsMd(linked, rel, 'apply', none), failed('blocked', 'AGENTS.md is a symlink; refusing to write through it'))
})

test('writeAtomic replaces the file, or throws and leaves no temp file', () => {
  const file = join(tmp(), 'f')
  writeAtomic(file, 'one')
  writeAtomic(file, 'two')
  assert.equal(readFileSync(file, 'utf8'), 'two')
  const folder = join(tmp(), 'd')
  mkdirSync(join(folder, 'keep'), { recursive: true })
  const r = capture(() => assert.throws(() => writeAtomic(folder, 'x'), /rename/))
  assert.equal(r.err, '')
})
