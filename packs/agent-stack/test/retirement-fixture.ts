import type { TestContext } from 'node:test'
import fs, {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply, plan, RECEIPT, sha256, type Mode } from '../src/install.ts'

export const BOOT = 'AGENTS.stack.md'
export const OLD = 'skills/old-guide/SKILL.md'
export const NEW = 'skills/new-guide/SKILL.md'
export const PACKET = 'packets/new-guide/SKILL.md'
export const LEGACY = 'cyto-install-receipt.json'
export const modes = ['copy', 'symlink'] as const
export const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
export const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })

export function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'siso-retire-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, root: join(dir, 'source'), target: join(dir, 'installed') }
}

// Do not follow even a dangling link when checking that an install was a no-op.
export function snapshot(dir: string): string[] {
  const entries: string[] = []
  function visit(rel: string) {
    const path = join(dir, rel)
    const st = lstatSync(path)
    if (st.isSymbolicLink()) entries.push(`${rel} -> ${readlinkSync(path)}`)
    else if (st.isDirectory()) {
      entries.push(`${rel}/`)
      for (const name of readdirSync(path).toSorted()) visit(join(rel, name))
    } else entries.push(`${rel} ${sha256(readFileSync(path))}`)
  }
  visit('')
  return entries
}

export function fixture(t: TestContext, mode: Mode, rel = OLD) {
  const { dir, root, target } = sandbox(t)
  put(join(root, BOOT), 'boot v1')
  put(join(root, rel), 'original')
  const installed = apply(target, mode, '1', plan(root, target, mode, false))
  const dest = join(target, rel)
  const retire = () => rmSync(dirname(join(root, rel)), { recursive: true })
  const edit = () => {
    if (mode === 'copy') writeFileSync(dest, 'local edits')
    else {
      const other = join(dir, 'other')
      put(other, 'original') // Even the correct hash cannot authorize a different link.
      unlinkSync(dest)
      symlinkSync(other, dest)
    }
  }
  return { dir, root, target, dest, installed, retire, edit }
}

// Trigger a deterministic failure after the data changes, just before the receipt would be replaced.
export function failReceipt(t: TestContext, target: string, beforeFailure: () => void, run: () => void) {
  const path = join(realpathSync(target), RECEIPT)
  const original = fs.renameSync
  const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path) {
      beforeFailure()
      throw new Error('simulated receipt failure')
    }
    original(from, to)
  })
  syncBuiltinESMExports()
  try { run() } finally { rename.mock.restore(); syncBuiltinESMExports() }
}
