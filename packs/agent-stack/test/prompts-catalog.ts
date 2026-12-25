// A small Prompts OS catalog built in memory, shared by the compose, search, log and hub tests.
import { after } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PromptsCatalog } from '../src/prompt-os.ts'
import type { BrickRole, PromptBrick, PromptMission } from '../src/prompt-os-types.ts'

const made: string[] = []
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })
export const mkDir = () => { const d = mkdtempSync(join(tmpdir(), 'siso-prompts-c-')); made.push(d); return d }
export const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

export const brick = (id: string, role: BrickRole, patch: Partial<PromptBrick> = {}): PromptBrick =>
  ({ id, role, title: `T ${id}`, domains: ['gamma'], summary: `sum ${id}`, instruction: `do ${id}.`, tags: [], source: 'here', ...patch })
export const mission = (id: string, bricks: string[], patch: Partial<PromptMission> = {}): PromptMission => ({
  id, title: `M ${id}`, domain: 'alpha', domains: ['alpha'], source: 'here', effort: 'low', prLabel: `pr-${id}`, summary: `about ${id}`, bricks,
  playbook: [`play ${id}`, 'shared play'], ...patch,
})
export function catalogOf(bricks: PromptBrick[], missions: PromptMission[]): PromptsCatalog {
  return {
    root: '.', bricks, missions, brickById: new Map(bricks.map((b) => [b.id, b])), missionById: new Map(missions.map((m) => [m.id, m])),
    domains: [...new Set([...bricks.flatMap((b) => b.domains), ...missions.flatMap((m) => m.domains)])].toSorted(),
  }
}
export const catalog = catalogOf([
  brick('obj-zed', 'objective', { domains: ['zeta'] }),
  brick('evi-log', 'evidence', { tags: ['tagword'], conflictsWith: ['evi-old'] }),
  brick('evi-old', 'evidence'),
  brick('top-fan', 'topology', { instruction: 'fan out widely.' }),
  brick('gate-no-number-no-theory', 'gate'),
  brick('con-auto-merge-safe-wins', 'contract'),
  brick('con-other', 'contract', { conflictsWith: [] }),
], [
  mission('perf-run', ['con-other', 'obj-zed', 'evi-old', 'gate-no-number-no-theory'], { effort: 'high', domains: ['alpha', 'beta'] }),
  mission('lean-cut', ['obj-zed', 'top-fan'], { domain: 'delta', domains: ['epsilon'], effort: 'low' }),
])
