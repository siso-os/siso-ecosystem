// A minimal valid spell catalog built in a temp folder, so a test can break one field and read the one finding it causes.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from '../src/spells.ts'
import { mkTmp } from './helpers.ts'

export const TODAY = '2026-12-14'
export const REVIEW_BY = '2027-01-14'

export const spellMd = (id: string, extra = ''): string => ['---', `name: ${id}`, 'school: cantrip', 'tier: T0-cantrip', 'description: Checks one file.',
  `reviewBy: "${REVIEW_BY}"`, 'disable-model-invocation: false', '---', '', `# ${id}`, '', 'Checks one file.', '', '```sh', 'node --check a.mjs', '```', extra]
  .join('\n')

type Fields = Record<string, unknown>
/** The parts of a manifest a test reaches into; everything else stays unknown. */
export type Manifest = Fields & { ablation: Fields; evolution: Fields; lineage: Fields; spellSha256: string }

export function manifestFor(id: string, md: string): Manifest {
  return {
    schema: 'siso.spell/1', id, title: 'Demo spell', school: 'cantrip', tier: 'T0-cantrip', version: '1.0.0', reviewBy: REVIEW_BY,
    invocation: { auto: false, disableModelInvocation: false, triggers: ['demo run'], maxActivePeers: 7 },
    mana: { maxTokens: 0, targetCastMs: 5, preferredModelClass: 'none' },
    reagents: { binaries: ['node'], paths: [], schemas: [], forbids: [] },
    counterspell: { machineGate: 'node x', falsifierCmd: 'node y', exitContract: '0=pass,1=falsified,2=unmeasurable', realArtifactTier: 'cli' },
    ablation: { status: 'untested', receiptPath: null, deltaPassRatePp: null, deltaCostPct: null },
    lineage: { peopleGraphIds: [], upstreamRepo: null, upstreamCommit: null, license: 'MIT' },
    evolution: { aftercastSubSpell: null, autoEvolve: false, maxLinesHardCap: 65, promotionPolicy: 'ablation-gated', recursionDepthLimit: 0 },
    spellSha256: sha256(md),
  }
}

const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null

/** An edit that sets, or with undefined removes, the field at a dotted path. */
export const set = (path: string, value: unknown) => (m: Fields): void => {
  const keys = path.split('.'), last = keys.pop() as string
  const at = keys.reduce<Fields>((o, k) => {
    const next = o[k]
    if (!isFields(next)) throw new Error(`no object at ${k}`)
    return next
  }, m)
  if (value === undefined) delete at[last]
  else at[last] = value
}

export function addSpell(root: string, id: string, md = spellMd(id), manifest: unknown = manifestFor(id, md)): string {
  const dir = join(root, 'spells', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SPELL.md'), md)
  writeFileSync(join(dir, 'spell.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  return dir
}

export function makeRoot(ids: string[] = ['alpha', 'beta']): string {
  const root = mkTmp('siso-fix-')
  mkdirSync(join(root, 'spells'), { recursive: true })
  for (const id of ids) addSpell(root, id)
  return root
}

export function addGrimoire(root: string, name: string, body: unknown): void {
  mkdirSync(join(root, 'grimoires'), { recursive: true })
  writeFileSync(join(root, 'grimoires', `${name}.json`), typeof body === 'string' ? body : JSON.stringify(body))
}
export const grimoire = (id: string, spells: string[]) => ({ schema: 'siso.grimoire/1', id, title: 'Core book', spells })
