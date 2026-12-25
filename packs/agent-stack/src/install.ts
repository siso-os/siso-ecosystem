// Safe installer core. Only a matching prior receipt and an untouched destination authorize retirement.
// --force is confined to incoming files. Never follow a destination link or remove a user's directory.
import { createHash } from 'node:crypto'
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { listPacketDirs, listSkillDirs } from './skills.ts'
import { inventory, installPath, type Mode, type Receipt } from './install-receipt.ts'
export { RECEIPT, receiptName, readReceipt, type Mode, type Receipt } from './install-receipt.ts'

const lstat = (p: string) => lstatSync(p, { throwIfNoEntry: false })
export type Kind = 'create' | 'update' | 'unchanged' | 'overwrite' | 'remove' | 'conflict' | 'blocked'
export type Action = { rel: string; src: string; dest: string; kind: Kind; sha256: string; why?: string }

export const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex')

/** The files the stack installs: the boot file, each skill's SKILL.md, and each on-demand packet's SKILL.md. */
export function sourceFiles(root: string): Array<{ rel: string; src: string }> {
  const files = [{ rel: 'AGENTS.stack.md', src: join(root, 'AGENTS.stack.md') }]
  for (const name of listSkillDirs(root)) files.push({ rel: `skills/${name}/SKILL.md`, src: join(root, 'skills', name, 'SKILL.md') })
  for (const name of listPacketDirs(root)) files.push({ rel: `packets/${name}/SKILL.md`, src: join(root, 'packets', name, 'SKILL.md') })
  return files
}

/** Throws when the target is unusable: a file, a link, or the stack's own source tree. */
export function checkTarget(root: string, target: string): string {
  const st = lstat(target)
  if (st && !st.isDirectory()) throw new Error(`target ${target} exists and is not a directory`)
  let probe = resolve(target)
  while (!lstat(probe)) probe = dirname(probe)
  const real = join(realpathSync(probe), relative(probe, resolve(target)))
  const src = realpathSync(root)
  if (real === src || real.startsWith(src + sep)) throw new Error('target is inside the stack source tree; pick another directory')
  return real
}

type Content = { type: 'file'; hash: string } | { type: 'link'; to: Buffer }
type Entry = Content | { type: 'blocked'; why: string } | undefined

// lstat every parent before inspecting the leaf. Missing is distinct from inaccessible or a dangling link.
function inspect(target: string, rel: string): Entry {
  let path = target
  for (const part of rel.split('/')) {
    const parent = lstat(path)
    if (!parent) return undefined
    if (!parent.isDirectory()) return { type: 'blocked', why: 'a parent is a symlink or not a directory' }
    path = join(path, part)
  }
  const st = lstat(path)
  if (!st) return undefined
  if (st.isSymbolicLink()) return { type: 'link', to: readlinkSync(path, { encoding: 'buffer' }) }
  if (st.isFile()) return { type: 'file', hash: sha256(readFileSync(path)) }
  return { type: 'blocked', why: st.isDirectory() ? 'a directory is in the way; never removed' : 'unsupported file type' }
}

function scan(root: string, target: string, mode: Mode, force: boolean) {
  const location = checkTarget(root, target)
  const { name, receipt, text } = inventory(target)
  const managed = new Map((receipt?.files ?? []).map((f) => [f.path, f.sha256]))
  const before = new Map<string, Entry>([[name, text === undefined ? undefined : { type: 'file', hash: sha256(text) }]])
  const actions: Action[] = []
  function visit(rel: string, src: string, hash: string, retired: boolean) {
    const dest = join(target, rel)
    const entry = inspect(target, rel)
    before.set(rel, entry)
    const add = (kind: Kind, why?: string) => {
      actions.push({ rel, src, dest, kind, sha256: hash, ...(why ? { why } : {}) })
    }
    if (entry?.type === 'blocked') return add('blocked', entry.why)
    const exactLink = entry?.type === 'link' && entry.to.equals(Buffer.from(src))
    if (retired) {
      if (!entry) return // Already gone. Forget the row only when the whole install succeeds.
      const exactCopy = entry.type === 'file' && entry.hash === hash
      if ((receipt?.mode === 'copy' && exactCopy) || (receipt?.mode === 'symlink' && exactLink)) return add('remove', 'retired from stack')
      return add('blocked', 'retired path was edited or replaced since install')
    }
    if (!entry) return add('create')
    if (entry.type === 'link') {
      if (mode === 'symlink' && exactLink) return add('unchanged')
      if (exactLink && receipt?.mode === 'symlink' && managed.has(rel)) return add('update', 'mode change')
      return add(force ? 'overwrite' : 'conflict', 'unmanaged symlink')
    }
    if (mode === 'copy' && entry.hash === hash) return add('unchanged')
    if (receipt?.mode === 'copy' && managed.get(rel) === entry.hash) return add('update', mode === 'copy' ? 'source changed' : 'mode change')
    return add(force ? 'overwrite' : 'conflict', !force && managed.has(rel) ? 'edited since install' : 'unmanaged file')
  }
  for (const { rel, src } of sourceFiles(root)) {
    if (!installPath(rel)) throw new Error('Invalid stack source path.')
    visit(rel, src, sha256(readFileSync(src)), false)
    managed.delete(rel)
  }
  for (const [rel, hash] of managed) visit(rel, join(root, rel), hash, true)
  return { root, target, location, mode, force, name, text, before, actions }
}

// Keep preconditions private and separate from the caller's mutable list and the portable schema-1 receipt.
const plans = new WeakMap<Action[], ReturnType<typeof scan>>()

export function plan(root: string, target: string, mode: Mode, force: boolean): Action[] {
  const snapshot = scan(resolve(root), resolve(target), mode, force)
  const actions = snapshot.actions.map(a => ({ ...a }))
  plans.set(actions, snapshot)
  return actions
}

export function receiptFor(version: string, mode: Mode, actions: Action[]): Receipt {
  const files = actions.filter(x => x.kind !== 'remove').map(x => ({ path: x.rel, sha256: x.sha256 }))
  return { schema: 1, tool: 'siso-agent-stack', version, mode, files: files.toSorted((x, y) => x.path.localeCompare(y.path)) }
}

const stale = () => new Error('Install plan is stale or invalid. Plan the install again.')

/** Applies the original conflict-free plan. Publish the receipt last and undo changes in reverse on failure. */
export function apply(target: string, mode: Mode, version: string, actions: Action[]): Receipt {
  if (actions.some(x => x.kind === 'conflict' || x.kind === 'blocked')) throw new Error('refusing to apply a plan with conflicts')
  const p = plans.get(actions)
  if (!p || p.target !== resolve(target) || p.mode !== mode || !isDeepStrictEqual(p.actions, actions) ||
      !isDeepStrictEqual(p, scan(p.root, p.target, mode, p.force))) throw stale()
  const receipt = receiptFor(version, mode, p.actions)
  const text = `${JSON.stringify(receipt, null, 2)}\n`
  const changes = p.actions.filter(x => x.kind !== 'unchanged')
  if (!changes.length && p.text === text) return receipt

  const { location: base, before } = p
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(join(base, '.siso-install-'))
  const workspace = lstatSync(work, { bigint: true })
  const staged = new Map<string, Entry>()
  const undo: Array<() => void> = []
  let keep = false
  const checkWork = () => {
    const st = lstatSync(work, { bigint: true })
    if (st.dev !== workspace.dev || st.ino !== workspace.ino || !st.isDirectory()) throw stale()
  }
  const expect = (rel: string, entry: Entry) => {
    checkWork()
    if (!isDeepStrictEqual(inspect(base, rel), entry)) throw stale()
  }
  // Stage on the same filesystem. Preserve old files by inode and links by their exact text, without following them.
  function publish(rel: string, next?: Content, bytes?: Buffer) {
    const dest = join(base, rel)
    const old = before.get(rel)
    const saved = `old-${undo.length}`
    const backup = join(work, saved)
    expect(rel, old)
    if (!next) {
      renameSync(dest, backup)
      staged.set(saved, old)
      undo.push(() => { expect(rel, undefined); renameSync(backup, dest) })
      if (!isDeepStrictEqual(inspect(work, saved), old)) throw stale()
      return
    }
    const tmp = join(work, 'next')
    if (next.type === 'link') symlinkSync(next.to, tmp)
    else {
      if (!bytes || sha256(bytes) !== next.hash) throw stale()
      writeFileSync(tmp, bytes, { flag: 'wx' })
    }
    staged.set('next', next)
    mkdirSync(dirname(dest), { recursive: true })
    if (old?.type === 'file') linkSync(dest, backup)
    if (old?.type === 'link') symlinkSync(old.to, backup)
    if (old) staged.set(saved, old)
    expect(rel, old)
    renameSync(tmp, dest)
    staged.delete('next')
    undo.push(() => {
      expect(rel, next)
      if (old) renameSync(backup, dest)
      else unlinkSync(dest)
    })
  }
  const removeStaged = () => {
    checkWork()
    for (const [name, expected] of staged) {
      const actual = inspect(work, name)
      if (!actual) continue // Already restored.
      if (!isDeepStrictEqual(actual, expected)) throw new Error(`Staged file changed. Inspect ${work}`)
      unlinkSync(join(work, name))
    }
    rmdirSync(work)
  }
  try {
    for (const x of changes) {
      if (x.kind === 'remove') publish(x.rel)
      else if (mode === 'symlink') publish(x.rel, { type: 'link', to: Buffer.from(x.src) })
      else publish(x.rel, { type: 'file', hash: x.sha256 }, readFileSync(x.src))
    }
    const installed = scan(p.root, p.target, mode, p.force)
    if (installed.location !== base || installed.name !== p.name || installed.text !== p.text ||
        installed.actions.some(x => x.kind !== 'unchanged') ||
        !isDeepStrictEqual(receiptFor(version, mode, installed.actions), receipt)) throw stale()
    if (p.text !== text) publish(p.name, { type: 'file', hash: sha256(text) }, Buffer.from(text))
  } catch (cause) {
    const errors: unknown[] = []
    for (const restore of undo.toReversed()) {
      try { restore() } catch (e) { errors.push(e) }
    }
    if (errors.length) {
      keep = true
      throw new AggregateError([cause, ...errors], `Install rollback incomplete. Recover backups from ${work}`, { cause })
    }
    throw cause
  } finally {
    if (!keep) removeStaged()
  }
  return receipt
}
