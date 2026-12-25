import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { apply, plan, readReceipt, RECEIPT, sha256, sourceFiles } from '../src/install.ts'
import { BOOT, OLD, NEW, LEGACY, put, sandbox, snapshot, fixture, failReceipt } from './retirement-fixture.ts'
import { must } from '../src/must.ts'

test('a separate conflict prevents an otherwise valid removal and preserves the prior inventory', t => {
  const { root, target, retire } = fixture(t, 'copy')
  retire()
  put(join(root, NEW), 'incoming')
  put(join(target, NEW), 'local')
  const before = snapshot(target)
  const actions = plan(root, target, 'copy', false)
  assert.equal(actions.find(x => x.rel === OLD)?.kind, 'remove')
  assert.equal(actions.find(x => x.rel === NEW)?.kind, 'conflict')
  assert.throws(() => apply(target, 'copy', '2', actions), /conflict/)
  assert.deepEqual(snapshot(target), before)
})

test('rollback preserves a concurrent edit, recovers other paths and retains the original for recovery', t => {
  const { root, target, dest, retire, installed } = fixture(t, 'copy')
  retire()
  put(join(root, BOOT), 'boot v2')
  const actions = plan(root, target, 'copy', false)
  failReceipt(t, target, () => put(join(target, BOOT), 'concurrent edit'), () => {
    assert.throws(() => apply(target, 'copy', '2', actions), /rollback incomplete/)
  })
  assert.equal(readFileSync(join(target, BOOT), 'utf8'), 'concurrent edit')
  assert.equal(readFileSync(dest, 'utf8'), 'original')
  assert.deepEqual(readReceipt(target), installed)
  const work = readdirSync(target).find(name => name.startsWith('.siso-install-'))
  assert.ok(work)
  assert.ok(readdirSync(join(target, work)).some(name => readFileSync(join(target, work, name), 'utf8') === 'boot v1'))
})

test('a dangling link with a path alias is not the exact installed link', t => {
  const { root, target, dest, retire } = fixture(t, 'symlink')
  retire()
  unlinkSync(dest)
  symlinkSync(`${root}/./${OLD}`, dest)
  const before = snapshot(target)
  assert.throws(() => apply(target, 'symlink', '2', plan(root, target, 'symlink', true)), /conflict/)
  assert.deepEqual(snapshot(target), before)
})

test('rejects invalid, aliased or duplicate inventory rows before any installation', t => {
  const { root, dir, target, installed, retire } = fixture(t, 'copy')
  retire()
  put(join(dir, 'outside'), 'original')
  const row = { path: OLD, sha256: sha256('original') }
  const invalid = [
    ...['../outside', join(dir, 'outside'), BOOT + '/..', 'notes.md', RECEIPT, './' + OLD, OLD + '/', OLD + '\0',
      'skills/../SKILL.md', 'skills//SKILL.md', 'skills//old-guide/SKILL.md', 'skills/old-guide/../old-guide/SKILL.md',
      'skills/Old-Guide/SKILL.md', 'skills/old-guide/other.md', 'skills\\old-guide\\SKILL.md', 'other/old-guide/SKILL.md',
    ].map(path => ({ ...row, path })),
    row, { ...row, sha256: sha256('different') }, { path: BOOT, sha256: sha256('boot v1') },
    { path: NEW, sha256: [row.sha256] }, { path: NEW, sha256: 'bad' }, null,
  ]
  for (const entry of invalid) {
    put(join(target, RECEIPT), JSON.stringify({ ...installed, files: [...installed.files, entry] }))
    const before = snapshot(dir)
    assert.throws(() => plan(root, target, 'copy', true), /Cannot recognize/)
    assert.deepEqual(snapshot(dir), before)
  }
})

test('duplicate receipt names, symlinked receipts and linked install roots are refused', t => {
  const { root, dir, target, retire } = fixture(t, 'copy')
  retire()
  const legacy = join(target, LEGACY)
  copyFileSync(join(target, RECEIPT), legacy)
  assert.throws(() => plan(root, target, 'copy', true), /Both install receipts/)
  unlinkSync(legacy)
  renameSync(join(target, RECEIPT), join(dir, 'foreign'))
  symlinkSync(join(dir, 'foreign'), join(target, RECEIPT))
  assert.throws(() => plan(root, target, 'copy', true), /regular file/)
  symlinkSync(target, join(dir, 'redirect'))
  assert.throws(() => plan(root, join(dir, 'redirect'), 'copy', true), /directory|symlink/)
})

for (const parent of ['skills', 'skills/old-guide']) {
  test(`a linked ${parent} blocks both stale and fresh plans without following it`, t => {
    const { root, dir, target, retire } = fixture(t, 'copy')
    retire()
    put(join(root, NEW), 'new')
    const actions = plan(root, target, 'copy', false)
    const outside = join(dir, 'outside')
    renameSync(join(target, parent), outside)
    symlinkSync(outside, join(target, parent))
    const before = snapshot(dir)
    assert.throws(() => apply(target, 'copy', '2', actions), /stale/)
    const fresh = plan(root, target, 'copy', true)
    assert.equal(fresh.find(x => x.rel === OLD)?.kind, 'blocked')
    if (parent === 'skills') assert.equal(fresh.find(x => x.rel === NEW)?.kind, 'blocked')
    assert.throws(() => apply(target, 'copy', '2', fresh), /conflict/)
    assert.deepEqual(snapshot(dir), before)
  })
}

for (const change of ['source', 'receipt', 'forced destination', 'restored source', 'action', 'omitted action']) {
  test(`rejects changes to ${change} between plan and apply`, t => {
    const { dir, root, target, retire } = fixture(t, 'copy')
    retire()
    put(join(root, NEW), 'new')
    put(join(target, NEW), 'foreign')
    const actions = plan(root, target, 'copy', true)
    if (change === 'source') writeFileSync(join(root, NEW), 'newer')
    if (change === 'receipt') writeFileSync(join(target, RECEIPT), JSON.stringify(readReceipt(target)))
    if (change === 'forced destination') writeFileSync(join(target, NEW), 'different')
    if (change === 'restored source') put(join(root, OLD), 'original')
    if (change === 'action') must(actions[0]).dest = join(dir, 'foreign')
    if (change === 'omitted action') actions.pop()
    const before = snapshot(dir)
    assert.throws(() => apply(target, 'copy', '2', actions), /stale/)
    assert.deepEqual(snapshot(dir), before)
  })
}

test('CLI dry-run prints planned retirement, preserves bytes and refuses a forced edited retirement', t => {
  const { root, target, dir } = sandbox(t)
  const project = join(import.meta.dirname, '..')
  for (const { rel, src } of sourceFiles(project)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    copyFileSync(src, join(root, rel))
  }
  const old = 'packets/obsolete-guide/SKILL.md'
  put(join(root, old), 'prior guide')
  apply(target, 'copy', '1', plan(root, target, 'copy', false))
  rmSync(dirname(join(root, old)), { recursive: true })
  const run = (...args: string[]) => spawnSync(process.execPath, [
    join(project, 'bin/siso-install.ts'), '--root', root, '--target', target, '--dry-run', ...args,
  ], { encoding: 'utf8', env: { HOME: dir, TZ: 'UTC' } })
  const before = snapshot(target)
  const good = run()
  assert.equal(good.status, 0, good.stderr)
  assert.match(good.stdout, /^remove\s+packets\/obsolete-guide\/SKILL\.md/m)
  assert.match(good.stdout, /dry run: .*nothing written/)
  assert.deepEqual(snapshot(target), before)
  put(join(target, old), 'mine')
  const edited = snapshot(target)
  const bad = run('--force')
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /^blocked\s+packets\/obsolete-guide\/SKILL\.md/m)
  assert.doesNotMatch(bad.stderr, /re-run with --force/)
  assert.deepEqual(snapshot(target), edited)
})
