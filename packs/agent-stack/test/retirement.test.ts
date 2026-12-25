import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { apply, plan, readReceipt, RECEIPT, receiptFor, sha256, sourceFiles } from '../src/install.ts'
import { BOOT, OLD, NEW, PACKET, LEGACY, modes, put, stat, snapshot, fixture, failReceipt } from './retirement-fixture.ts'

for (const mode of modes) {
  for (const change of ['rename', 'removal', 'replacement']) {
    for (const edited of [false, true]) {
      test(`${mode} ${change} with ${edited ? 'edited' : 'untouched'} prior destination`, t => {
        const rel = change === 'removal' ? PACKET : OLD
        const { root, target, dest, retire, edit } = fixture(t, mode, rel)
        put(join(dirname(dest), 'notes.md'), 'mine')
        put(join(target, 'skills/mine/SKILL.md'), 'unmanaged')
        if (change === 'rename') renameSync(dirname(join(root, rel)), dirname(join(root, NEW)))
        else retire()
        if (change === 'replacement') put(join(root, PACKET), 'replacement')
        if (mode === 'symlink') assert.ok(stat(dest)?.isSymbolicLink() && !existsSync(dest))
        if (edited) edit()
        const before = snapshot(target)
        for (const force of [false, true]) {
          const actions = plan(root, target, mode, force)
          assert.deepEqual(snapshot(target), before)
          const prior = actions.find(x => x.rel === rel)
          if (edited) {
            assert.equal(prior?.kind, 'blocked')
            assert.throws(() => apply(target, mode, '2', actions), /conflict/)
            assert.deepEqual(snapshot(target), before)
            continue
          }
          assert.equal(prior?.kind, 'remove')
          assert.ok(!receiptFor('2', mode, actions).files.some(f => f.path === rel))
          const result = apply(target, mode, '2', actions)
          assert.equal(stat(dest), undefined)
          assert.equal(readFileSync(join(dirname(dest), 'notes.md'), 'utf8'), 'mine')
          assert.equal(readFileSync(join(target, 'skills/mine/SKILL.md'), 'utf8'), 'unmanaged')
          assert.deepEqual(result.files.map(f => f.path).toSorted(), sourceFiles(root).map(f => f.rel).toSorted())
          assert.deepEqual(readReceipt(target), result)
          for (const f of sourceFiles(root)) {
            const out = join(target, f.rel)
            assert.equal(lstatSync(out).isSymbolicLink(), mode === 'symlink')
            assert.deepEqual(readFileSync(out), readFileSync(f.src))
          }
          const again = plan(root, target, mode, false)
          assert.ok(again.every(x => x.kind === 'unchanged'))
          assert.deepEqual(apply(target, mode, '2', again), result)
          break
        }
      })
    }
  }

  test(`${mode} same-path source replacement updates the inventory without retiring anything`, t => {
    const { root, target, dest, edit } = fixture(t, mode)
    writeFileSync(join(root, OLD), 'revised')
    const actions = plan(root, target, mode, false)
    assert.equal(actions.find(x => x.rel === OLD)?.kind, mode === 'copy' ? 'update' : 'unchanged')
    const updated = apply(target, mode, '2', actions)
    assert.equal(updated.files.find(f => f.path === OLD)?.sha256, sha256('revised'))
    assert.equal(readFileSync(dest, 'utf8'), 'revised')
    edit()
    writeFileSync(join(root, OLD), 'third')
    const before = snapshot(target)
    assert.throws(() => apply(target, mode, '3', plan(root, target, mode, false)), /conflict/)
    assert.deepEqual(snapshot(target), before)
  })

  test(`${mode} retirement uses the prior mode and preserves the legacy receipt name`, t => {
    const { root, target, dest, retire } = fixture(t, mode)
    renameSync(join(target, RECEIPT), join(target, LEGACY))
    retire()
    const next = mode === 'copy' ? 'symlink' : 'copy'
    const result = apply(target, next, '2', plan(root, target, next, false))
    assert.equal(stat(dest), undefined)
    assert.ok(lstatSync(dirname(dest)).isDirectory())
    assert.equal(stat(join(target, RECEIPT)), undefined)
    assert.equal(result.mode, next)
    assert.deepEqual(readReceipt(target), result)
    assert.deepEqual(result.files.map(f => f.path), [BOOT])
  })

  test(`${mode} an absent retirement is forgotten only after a conflict-free apply`, t => {
    const { root, target, retire, dest } = fixture(t, mode)
    retire()
    unlinkSync(dest)
    put(join(root, NEW), 'new')
    put(join(target, NEW), 'mine')
    const before = snapshot(target)
    const actions = plan(root, target, mode, false)
    assert.equal(actions.find(x => x.rel === NEW)?.kind, 'conflict')
    assert.throws(() => apply(target, mode, '2', actions), /conflict/)
    assert.deepEqual(snapshot(target), before)
    const next = plan(root, target, mode, true)
    assert.ok(!next.some(x => x.kind === 'remove'))
    assert.ok(!apply(target, mode, '2', next).files.some(f => f.path === OLD))
  })

  test(`${mode} a changed destination type never authorizes retirement, even with --force`, t => {
    const { root, target, retire, dest } = fixture(t, mode)
    retire()
    unlinkSync(dest)
    if (mode === 'copy') symlinkSync(join(root, OLD), dest)
    else put(dest, 'original')
    for (const type of ['replaced', 'directory']) {
      if (type === 'directory') { unlinkSync(dest); put(join(dest, 'keep'), 'mine') }
      const before = snapshot(target)
      assert.throws(() => apply(target, mode, '2', plan(root, target, mode, true)), /conflict/)
      assert.deepEqual(snapshot(target), before)
    }
  })

  test(`${mode} edits after planning block all changes before the first write`, t => {
    const { root, target, retire, edit } = fixture(t, mode)
    retire()
    put(join(root, NEW), 'new')
    const actions = plan(root, target, mode, true)
    edit()
    const before = snapshot(target)
    assert.throws(() => apply(target, mode, '2', actions), /stale/)
    assert.deepEqual(snapshot(target), before)
  })

  test(`${mode} a late receipt publication failure restores removals, writes and previous mode`, t => {
    const { root, target, retire, dest } = fixture(t, mode)
    retire()
    put(join(root, NEW), 'added')
    mkdirSync(dirname(join(target, NEW)), { recursive: true })
    const before = snapshot(target)
    const next = mode === 'copy' ? 'symlink' : 'copy'
    const actions = plan(root, target, next, false)
    failReceipt(t, target, () => {
      assert.equal(stat(dest), undefined)
      assert.ok(stat(join(target, NEW)))
    }, () => assert.throws(() => apply(target, next, '2', actions), /simulated receipt failure/))
    assert.deepEqual(snapshot(target), before)
  })
}
