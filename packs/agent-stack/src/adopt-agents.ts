// Shared types, path/name guards, kit.lock reader, and marker-bounded AGENTS.md planner for siso-adopt.
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { type Action, type Mode } from './install.ts'
import { type CreatorHashes } from './leak.ts'
import { asRecord, isStringArray, parseJson } from './parse-json.ts'
import { reportError } from './report-error.ts'
import { must } from './must.ts'

export const ADOPT_SCHEMA = 'siso.adopt/1'
export const DEFAULT_INSTALL_DIR = '.siso/portable'
export const POINTER_START = '<!-- siso-agent-stack:start -->'
export const POINTER_END = '<!-- siso-agent-stack:end -->'
const KIT_SECTION_OPEN = "<!-- siso-kit: from here to the end mark is the kit's, written by sync -->"
const KIT_SECTION_CLOSE = '<!-- siso-kit: end -->'
export const KIT_ROLES = ['client', 'pack', 'data', 'source', 'core'] as const
export type KitRole = (typeof KIT_ROLES)[number]
export type RunMode = 'apply' | 'dry-run' | 'check'

export type AdoptOptions = {
  target: string; root?: string; installDir?: string; mode?: Mode; modeExplicit?: boolean
  kit?: string | undefined; name?: string | undefined; role?: KitRole; skills?: string[] | undefined
  force?: boolean; noGit?: boolean; dryRun?: boolean; check?: boolean; creatorHashes?: CreatorHashes[]
}
export type AdoptIssue = {
  step: 'source' | 'stack' | 'agents-md' | 'kit'
  kind: 'missing' | 'drift' | 'conflict' | 'blocked' | 'leak' | 'error'
  path: string; message: string
}
export type StackStep = {
  status: 'unchanged' | 'created' | 'updated' | 'create' | 'update' | 'missing' | 'drift' | 'conflict' | 'blocked'
  installDir: string; installMode: Mode; receipt: string | null
  counts: { create: number; update: number; overwrite: number; remove: number; unchanged: number; conflict: number; blocked: number }
  changes: Array<{ kind: Action['kind']; path: string; why?: string }>
}
export type AgentsMdStep = {
  status: 'unchanged' | 'created' | 'updated' | 'create' | 'update' | 'missing' | 'drift' | 'conflict' | 'blocked'
  path: 'AGENTS.md'; pointer: string; note?: string
}
export type KitStep = {
  status: 'skipped' | 'ok' | 'unchanged' | 'initialized' | 'synced' | 'init' | 'sync' | 'missing' | 'drift' | 'conflict' | 'error'
  kitPath?: string; kitLockPresent: boolean; name?: string; role?: KitRole; skills?: string[]; detail: string
  findings?: Array<{ rule: string; file: string; line: number; message: string }>
}
export type AdoptResult = {
  schema: typeof ADOPT_SCHEMA; ok: boolean; exitCode: 0 | 1 | 2; mode: RunMode
  target: string; installDir: string; installMode: Mode
  stack: StackStep; agentsMd: AgentsMdStep; kit: KitStep; issues: AdoptIssue[]
}
export type KitLockState =
  | { present: false }
  | { present: true; guide: 'own' | 'kit' | 'invalid'; skills?: string[]; bedrockRef?: string }

export const lstat = (p: string) => lstatSync(p, { throwIfNoEntry: false })
export const isKitRole = (v: string): v is KitRole => (KIT_ROLES as readonly string[]).includes(v)
export const PROJECT_NAME_RE = /^[a-z][a-z0-9-]{0,63}$/

export function normalizeProjectName(dir: string): string {
  const raw = basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  const prefixed = /^[a-z]/.test(raw) ? raw : `app${raw ? `-${raw}` : ''}`
  return prefixed.slice(0, 64).replace(/-+$/g, '') || 'app'
}

export function normalizeInstallDir(raw: string): string {
  if (!raw || raw.includes('\0') || raw.includes('\\')) throw new Error(`invalid --install-dir "${raw}"`)
  if (isAbsolute(raw)) throw new Error('--install-dir must be relative to --target')
  const parts = raw.replace(/\/+$/g, '').split('/')
  if (!parts[0] || parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`invalid --install-dir "${raw}": use a relative subpath such as ${DEFAULT_INSTALL_DIR}`)
  }
  return parts.join('/')
}

// Use inline code so siso-kit's doc-links gate does not flag gitignored .siso/ paths.
export function pointerBlock(installRel: string): string {
  return [POINTER_START, `Use the project guides at \`${installRel}/AGENTS.stack.md\` for project-specific workflows.`, POINTER_END].join('\n')
}

function kitSectionRange(text: string): readonly [number, number] | null {
  const from = text.indexOf(KIT_SECTION_OPEN), to = text.lastIndexOf(KIT_SECTION_CLOSE)
  return from < 0 || to < from ? null : [from, to + KIT_SECTION_CLOSE.length]
}

export function readKitLockState(target: string): KitLockState {
  const lockPath = join(target, 'kit.lock')
  const st = lstat(lockPath)
  if (!st) return { present: false }
  if (!st.isFile()) return { present: true, guide: 'invalid' }
  try {
    const raw = asRecord(parseJson(readFileSync(lockPath, 'utf8')))
    const params = raw['params']
    if (!params || typeof params !== 'object') return { present: true, guide: 'invalid' }
    const rawSkills = asRecord(params)['skills']
    const skills = isStringArray(rawSkills) ? rawSkills : undefined
    const bedrockRef = typeof raw['bedrockRef'] === 'string' ? raw['bedrockRef'] : undefined
    return { present: true, guide: asRecord(params)['guide'] === 'own' ? 'own' : 'kit', ...(skills ? { skills } : {}), ...(bedrockRef ? { bedrockRef } : {}) }
  } catch {
    return { present: true, guide: 'invalid' }
  }
}

export function checkNoSymlinkPath(target: string, rel: string): string | null {
  const rootSt = lstat(target)
  if (rootSt && !rootSt.isDirectory()) return `target ${target} exists and is not a directory`
  if (!rootSt) return null
  let cur = target
  for (const part of rel.split('/')) {
    cur = join(cur, part)
    const st = lstat(cur)
    if (!st) return null
    if (st.isSymbolicLink()) return `${rel}: path component "${part}" is a symlink`
    if (!st.isDirectory()) return `${rel}: path component "${part}" exists and is not a directory`
  }
  return null
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function planAgentsMd(target: string, installRel: string, mode: RunMode, lock: KitLockState): {
  step: AgentsMdStep; writeContent?: string; issue?: AdoptIssue
} {
  const file = join(target, 'AGENTS.md'), pointer = `${installRel}/AGENTS.stack.md`, block = pointerBlock(installRel)
  const fail = (status: 'blocked' | 'conflict' | 'missing' | 'drift', why: string) => ({
    step: { status, path: 'AGENTS.md' as const, pointer, note: why },
    issue: { step: 'agents-md' as const, kind: status, path: 'AGENTS.md', message: why },
  })
  const st = lstat(file)
  if (st && !st.isFile()) return fail('blocked', st.isSymbolicLink() ? 'AGENTS.md is a symlink; refusing to write through it'
    : 'AGENTS.md is not a regular file')
  if (!st) return mode === 'check' ? fail('missing', `AGENTS.md is missing (expected pointer to ${pointer})`)
    : { step: { status: 'create', path: 'AGENTS.md', pointer }, writeContent: `${block}\n` }

  const text = readFileSync(file, 'utf8')
  const starts = [...text.matchAll(new RegExp(escapeRe(POINTER_START), 'g'))]
  const ends = [...text.matchAll(new RegExp(escapeRe(POINTER_END), 'g'))]
  const kitRange = kitSectionRange(text)
  if (starts.length > 0 || ends.length > 0) {
    if (starts.length !== 1 || ends.length !== 1) return fail('conflict', 'AGENTS.md has duplicate or unmatched siso-agent-stack markers')
    const startIdx = must(starts[0]).index ?? -1, endIdx = (must(ends[0]).index ?? -1) + POINTER_END.length
    if (startIdx >= endIdx) return fail('conflict', 'AGENTS.md has reversed siso-agent-stack markers')
    if (kitRange && startIdx >= kitRange[0] && endIdx <= kitRange[1]) return fail('conflict',
      'siso-agent-stack markers sit inside the siso-kit managed section')
    if (text.slice(startIdx, endIdx) === block) return { step: { status: 'unchanged', path: 'AGENTS.md', pointer } }
    if (mode === 'check') return fail('drift', `AGENTS.md pointer block drifts from ${pointer}`)
    return { step: { status: 'update', path: 'AGENTS.md', pointer, note: 'updating marker block only' },
      writeContent: `${text.slice(0, startIdx)}${block}${text.slice(endIdx)}` }
  }
  const outsideKit = kitRange ? `${text.slice(0, kitRange[0])}\n${text.slice(kitRange[1])}` : text
  if (outsideKit.includes(pointer)) return { step: { status: 'unchanged', path: 'AGENTS.md', pointer, note: 'existing manual pointer preserved' } }
  if (lock.present && lock.guide === 'kit') return fail('conflict',
    'AGENTS.md is wholly owned by siso-kit (kit.lock lacks params.guide: "own"); leaving it unchanged')
  if (mode === 'check') return fail('missing', `AGENTS.md lacks pointer to ${pointer}`)
  return { step: { status: 'update', path: 'AGENTS.md', pointer, note: 'appending marker block' },
    writeContent: text.trim() === '' ? `${block}\n` : `${text.trimEnd()}\n\n${block}\n` }
}

export function writeAtomic(file: string, content: string): void {
  const tmp = join(resolve(file, '..'), `.siso-adopt-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmp, content, { flag: 'wx' })
  try { renameSync(tmp, file) } catch (err) {
    try { unlinkSync(tmp) } catch (cleanupError) { reportError(`remove ${tmp}`, cleanupError) }
    throw err
  }
}
