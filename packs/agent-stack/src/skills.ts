// Skill validator: every skills/<name>/SKILL.md is parsed and refused unless it is lean, named after its directory,
// described, triggered, free of the 15 leak checks and free of absolute personal paths. Pure functions; the only
// file access is listSkills/loadSkills, which read inside the root they are given.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { scanForLeaks, type ScanOptions } from './leak.ts'
import { must } from './must.ts'

export const MAX_LINES = 149 // a skill must be < 150 lines
/** Marks an opt-in guide. Hosts decide how to display and enforce this field. */
export const DMI_KEY = 'disable-model-invocation'
export const NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
/** Personal or machine-specific paths that must never ship in a skill. */
const ABS_PATH_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\|~\/)/g

/** A finding. `leak` issues make the installer exit 2; the rest are plain invalid-skill errors (exit 1). */
export type Issue = { leak: boolean; msg: string }
export type FrontMatter = { data: Record<string, string | string[]>; body: string; errors: string[] }
export type Skill = { name: string; dir: string; text: string; lines: number; data: FrontMatter['data']; issues: Issue[] }

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, '$2')

/** A deliberately small YAML subset: `key: scalar`, `key: [a, b]`, and `key:` followed by `- item` lines. */
export function parseFrontmatter(text: string): FrontMatter {
  const errors: string[] = []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[0] !== '---') return { data: {}, body: text, errors: ['frontmatter: file must start with ---'] }
  const end = lines.indexOf('---', 1)
  if (end < 0) return { data: {}, body: text, errors: ['frontmatter: no closing ---'] }
  const data: Record<string, string | string[]> = {}
  let listKey: string | undefined
  for (const raw of lines.slice(1, end)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const item = raw.match(/^\s+-\s+(.*)$/)
    if (item && listKey) { (data[listKey] as string[]).push(unquote(must(item[1]))); continue }
    const kv = raw.match(/^([A-Za-z][\w-]*):\s*(.*)$/)
    if (!kv) { errors.push(`frontmatter: cannot parse line "${raw.slice(0, 40)}"`); listKey = undefined; continue }
    const [, key = '', val = ''] = kv
    if (key in data) errors.push(`frontmatter: duplicate key "${key}"`)
    if (val === '') { data[key] = []; listKey = key }
    else if (val.startsWith('[') && val.endsWith(']')) {
      data[key] = val.slice(1, -1).split(',').map(unquote).filter(Boolean)
      listKey = undefined
    } else { data[key] = unquote(val); listKey = undefined }
  }
  return { data, body: lines.slice(end + 1).join('\n'), errors }
}

/** Every reason a skill is refused. `dirName` is the directory the file lives in. */
export function validateSkill(dirName: string, text: string, scan: ScanOptions = {}): Issue[] {
  const issues: Issue[] = []
  const bad = (msg: string) => issues.push({ leak: false, msg })
  const fm = parseFrontmatter(text)
  for (const e of fm.errors) bad(e)
  const { name, description, triggers } = fm.data
  if (typeof name !== 'string' || !name) bad('name: required')
  else {
    if (!NAME_RE.test(name)) bad(`name: "${name}" must be lowercase a-z0-9-`)
    if (name !== dirName) bad(`name: "${name}" must match its directory "${dirName}"`)
  }
  if (typeof description !== 'string' || !description.trim()) bad('description: required and non-empty')
  else if (description.length > 400) bad(`description: ${description.length} chars, keep it under 400`)
  if (!Array.isArray(triggers) || triggers.length === 0 || triggers.some((t) => !t.trim())) bad('triggers: a non-empty list')
  const dmi = fm.data[DMI_KEY]
  if (dmi !== undefined && dmi !== 'true' && dmi !== 'false') bad(`${DMI_KEY}: must be true or false`)
  const lines = text.trimEnd().split('\n').length
  if (lines > MAX_LINES) bad(`length: ${lines} lines, must be < 150`)
  if (!fm.body.trim()) bad('body: empty')
  for (const m of text.matchAll(ABS_PATH_RE)) {
    issues.push({ leak: true, msg: `abs-path: "${m[0]}" is a personal or machine path (line ${text.slice(0, m.index).split('\n').length})` })
  }
  for (const f of scanForLeaks(text, scan)) issues.push({ leak: true, msg: `privacy: ${f.kind}/${f.rule} ${f.sample}` })
  return issues
}

/** Directory names under <root>/<folder> (sorted), whether or not they hold a valid SKILL.md. */
export function listDirs(root: string, folder: 'skills' | 'packets'): string[] {
  const base = join(root, folder)
  if (!existsSync(base)) return []
  return readdirSync(base).filter((n) => statSync(join(base, n)).isDirectory()).toSorted()
}

export const listSkillDirs = (root: string): string[] => listDirs(root, 'skills')
export const listPacketDirs = (root: string): string[] => listDirs(root, 'packets')

function loadFrom(root: string, folder: 'skills' | 'packets', scan: ScanOptions = {}): Skill[] {
  return listDirs(root, folder).map((name) => {
    const dir = join(root, folder, name)
    const file = join(dir, 'SKILL.md')
    if (!existsSync(file)) return { name, dir, text: '', lines: 0, data: {}, issues: [{ leak: false, msg: 'SKILL.md missing' }] }
    const text = readFileSync(file, 'utf8')
    return { name, dir, text, lines: text.trimEnd().split('\n').length, data: parseFrontmatter(text).data, issues: validateSkill(name, text, scan) }
  })
}

export const loadSkills = (root: string, scan: ScanOptions = {}): Skill[] => loadFrom(root, 'skills', scan)
export const loadPackets = (root: string, scan: ScanOptions = {}): Skill[] => loadFrom(root, 'packets', scan)
