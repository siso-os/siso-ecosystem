// `siso-install --check`: the whole stack, validated. Boot file size and leaks, every client brand, every skill.
// Exit code policy lives in exitFor(): 0 clean, 2 when ANY leak finding exists, 1 for any other refusal.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, validateBrand } from './brand.ts'
import { CHECK_COUNT, scanForLeaks, type ScanOptions } from './leak.ts'
import { DMI_KEY, listDirs, loadPackets, loadSkills, type Issue, type Skill } from './skills.ts'
import { asRecord, parseJson } from './parse-json.ts'

export const BOOT_BUDGET = 2048
export type Report = { lines: string[]; issues: Array<Issue & { where: string }>; skills: number; packets: number; clients: number }

export function runCheck(root: string, scan: ScanOptions = {}): Report {
  const issues: Report['issues'] = []
  const lines: string[] = []
  const add = (where: string, list: Issue[]) => { for (const i of list) issues.push({ ...i, where }) }

  const bootPath = join(root, 'AGENTS.stack.md')
  const bootText = existsSync(bootPath) ? readFileSync(bootPath, 'utf8') : undefined
  if (bootText === undefined) add('AGENTS.stack.md', [{ leak: false, msg: 'missing' }])
  else {
    const bytes = statSync(bootPath).size
    const boot: Issue[] = []
    if (bytes >= BOOT_BUDGET) boot.push({ leak: false, msg: `${bytes} B, budget is < ${BOOT_BUDGET} B` })
    for (const f of scanForLeaks(bootText, scan)) boot.push({ leak: true, msg: `privacy: ${f.kind}/${f.rule} ${f.sample}` })
    add('AGENTS.stack.md', boot)
    lines.push(`boot: ${bytes} B of ${BOOT_BUDGET}`)
  }

  const clientsDir = join(root, 'clients')
  const slugs = existsSync(clientsDir) ? readdirSync(clientsDir).filter((n) => statSync(join(clientsDir, n)).isDirectory()).toSorted() : []
  for (const slug of slugs) {
    const file = join(clientsDir, slug, 'brand.json')
    const where = `clients/${slug}/brand.json`
    if (!existsSync(file)) { add(where, [{ leak: false, msg: 'missing' }]); continue }
    let json: unknown
    try { json = parseJson(readFileSync(file, 'utf8')) } catch { add(where, [{ leak: false, msg: 'not valid JSON' }]); continue }
    const errors = validateBrand(json, scan)
    if (asRecord(json)['slug'] !== slug) errors.push(`slug: must equal its directory "${slug}"`)
    add(where, errors.map((msg) => ({ leak: msg.startsWith('privacy:'), msg })))
  }
  lines.push(`brands: ${slugs.length} checked (schema, WCAG contrast, design bar, leak gate)`)

  const skills = loadSkills(root, scan)
  for (const s of skills) add(`skills/${s.name}/SKILL.md`, s.issues)
  if (skills.length === 0) add('skills', [{ leak: false, msg: 'no skills found' }])
  lines.push(`skills: ${skills.length} checked (frontmatter, < 150 lines, ${CHECK_COUNT} leak checks, no absolute paths)`)
  const packets = loadPackets(root, scan)
  for (const p of packets) add(`packets/${p.name}/SKILL.md`, p.issues)
  lines.push(`packets: ${packets.length} checked (on-demand sub-skill packets, < 150 lines, ${CHECK_COUNT} leak checks)`)
  checkRoutes(root, bootText ?? '', skills, packets, issues)
  return { lines, issues, skills: skills.length, packets: packets.length, clients: slugs.length }
}

export const exitFor = (r: Report): 0 | 1 | 2 => (r.issues.some((i) => i.leak) ? 2 : r.issues.length ? 1 : 0)

// Check the same two hops a reader takes. The directory inventory is authoritative.
// Compare identifiers as data. Never execute prose or echo an unknown reference.
function checkRoutes(root: string, boot: string, skills: Skill[], packets: Skill[], issues: Report['issues']): void {
  const fail = (where: string, msg: string) => issues.push({ where, msg, leak: false })
  const route = (where: string, kind: string, refs: string[], names: string[]) => {
    const remaining = new Set(names)
    for (const ref of refs) if (!remaining.delete(ref)) fail(where, `duplicate or unknown ${kind} reference`)
    for (const name of remaining) fail(where, `missing ${kind} reference to ${name}`)
  }
  const hub = skills.find(s => s.name === 'bedrock-hub')
  if (!hub) fail('skills', 'missing bedrock-hub router')
  route('AGENTS.stack.md', 'skill', [...boot.matchAll(/^\d+\. `([^`\n]+)`/gm)].map(m => m[1] ?? ''), skills.map(s => s.name))
  route('skills/bedrock-hub/SKILL.md', 'packet',
    [...(hub?.text ?? '').matchAll(/`(packets\/[^`\n]+\/SKILL\.md)`/g)].map(m => m[1] ?? ''),
    packets.map(p => `packets/${p.name}/SKILL.md`))

  // Source commands run in SISO. The install target may have its own, unrelated bin/.
  const checkCommands = (where: string, text: string) => {
    for (const match of text.matchAll(/\bnode\s+(?:\.\/)?((?:bin|tools|scripts)\/[^\s`]+)/g)) {
      const path = match[1] ?? ''
      if (/^([\w-]+\/)+[\w.-]+$/.test(path) && statSync(join(ROOT, path), { throwIfNoEntry: false })?.isFile()) continue
      const line = text.slice(0, match.index).split('\n').length
      fail(where, `line ${line} references a missing SISO command. Check the script in the source checkout.`)
    }
  }
  checkCommands('AGENTS.stack.md', boot)
  for (const [folder, entries] of [['skills', skills], ['packets', packets]] as const) {
    // A partial copy can lose both a guide and its link. Compare with the package running this check.
    if (root !== ROOT) {
      const present = new Set(entries.map(s => s.name))
      for (const name of listDirs(ROOT, folder)) {
        if (!present.has(name)) fail(folder, `missing packaged guide ${name}`)
      }
    }
    for (const s of entries) {
      const file = `${folder}/${s.name}/SKILL.md`
      const enabled = s.data[DMI_KEY] !== 'true'
      if (enabled !== (folder === 'skills')) fail(file, 'skills stay model-invocable; packets load through bedrock-hub')
      checkCommands(file, s.text)
    }
  }
}
