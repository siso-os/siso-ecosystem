// Keep validation and ownership rules identical for legacy and current installations.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NAME_RE } from './skills.ts'
import { isRecord, parseJson } from './parse-json.ts'
import { must } from './must.ts'

export const RECEIPT = 'siso-install-receipt.json'
const LEGACY_RECEIPT = 'cyto-install-receipt.json'
const lstat = (p: string) => lstatSync(p, { throwIfNoEntry: false })

// An existing install keeps the same inventory, so old and new commands see the same updates.
export function receiptName(target: string): string {
  if (lstat(target)?.isSymbolicLink()) throw new Error('The install target must not be a symlink.')
  const prior = lstat(join(target, LEGACY_RECEIPT))
  const current = lstat(join(target, RECEIPT))
  if (prior && current) throw new Error('Both install receipts exist. Resolve the duplicate before updating.')
  const entry = prior ?? current
  if (entry && !entry.isFile()) throw new Error('The install receipt must be a regular file.')
  return prior ? LEGACY_RECEIPT : RECEIPT
}

export type Mode = 'copy' | 'symlink'
export type Receipt = { schema: 1; tool: 'siso-agent-stack'; version: string; mode: Mode; files: Array<{ path: string; sha256: string }> }

// Accept only the exact spellings the stack can install. Never normalize an inventory path into authority.
export function installPath(path: string): boolean {
  if (path === 'AGENTS.stack.md') return true
  const parts = path.split('/')
  return parts.length === 3 && (parts[0] === 'skills' || parts[0] === 'packets') && NAME_RE.test(must(parts[1])) && parts[2] === 'SKILL.md'
}

const isReceiptFile = (f: unknown): f is Receipt['files'][number] =>
  isRecord(f) && typeof f['path'] === 'string' && installPath(f['path']) && typeof f['sha256'] === 'string' && /^[a-f0-9]{64}$/.test(f['sha256'])

/** A receipt this tool wrote: known schema, only installable paths, each listed once. */
function isReceipt(r: unknown): r is Receipt {
  if (!isRecord(r) || r['schema'] !== 1 || r['tool'] !== 'siso-agent-stack' || typeof r['version'] !== 'string') return false
  if (r['mode'] !== 'copy' && r['mode'] !== 'symlink') return false
  const files = r['files']
  return Array.isArray(files) && files.every(isReceiptFile) && new Set(files.map((f) => f.path)).size === files.length
}

export function inventory(target: string): { name: string; receipt: Receipt | null; text?: string } {
  const name = receiptName(target)
  const file = join(target, name)
  if (!lstat(file)) return { name, receipt: null }
  const fail = new Error(`Cannot recognize ${name}. Keep the original and check the install directory.`)
  const text = readFileSync(file, 'utf8')
  let r: unknown
  try { r = parseJson(text) } catch { throw fail }
  if (!isReceipt(r)) throw fail
  return { name, receipt: r, text }
}

export function readReceipt(target: string): Receipt | null {
  return inventory(target).receipt
}
