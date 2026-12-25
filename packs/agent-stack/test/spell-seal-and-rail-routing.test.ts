import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { scanText } from '../src/bullshit-detector.ts'
import {
  checkSpellRailCompatibility,
  classifyModelRail,
  filterSpellsForModel,
  loadModelRailPolicy,
} from '../src/cantrips/model-rail-routing.ts'
import { sha256, validateManifest, verifySpell } from '../src/spells.ts'
import { TODAY, readJson } from './spells-helpers.ts'
import type { SpellRoutingManifest } from '../src/cantrips/model-rail-routing.ts'

const PROMOTED_GEMS = [
  'adversary',
  'arena',
  'benchmark-checklist',
  'blast-radius',
  'cli-for-agents',
  'council-loop',
  'show-me-your-work',
  'verifiable-frontend',
] as const

test('all 8 NEON-5 promoted hub gems verify clean, scan clean on bullshit-detector, and have truthful SISO lineage', () => {
  for (const id of PROMOTED_GEMS) {
    const rep = verifySpell(ROOT, id, TODAY)
    assert.deepEqual(rep.findings, [], `${id} verifySpell findings: ${JSON.stringify(rep.findings)}`)
    const md = readFileSync(join(ROOT, 'spells', id, 'SPELL.md'), 'utf8')
    const m = readJson(join(ROOT, 'spells', id, 'spell.json'))
    assert.equal(m['spellSha256'], sha256(md), `${id} sha256 matches SPELL.md`)
    assert.deepEqual(scanText(md, `${id}/SPELL.md`), [], `${id} bullshit-detector clean`)

    // META-B provenance fix: ZERO false cursor/plugins or fabricated external SPDX!
    assert.equal(m['lineage']['upstreamRepo'], 'siso-internal-hub', `${id} must record truthful siso-internal-hub lineage`)
    assert.equal(m['lineage']['upstreamCommit'], null, `${id} must not carry erroneous external commit hash`)
    assert.equal(m['lineage']['license'], 'siso-cleanroom', `${id} must carry truthful siso-cleanroom license`)
    assert.equal(/cursor\/plugins/i.test(JSON.stringify(m)), false, `${id} must never stamp cursor/plugins`)
  }
})

test('validateManifest refuses stamping unlicensed/restricted repos (e.g. cursor/plugins) in lineage.upstreamRepo', () => {
  const base = readJson(join(ROOT, 'spells/adversary/spell.json'))
  for (const badRepo of [
    'https://github.com/cursor/plugins',
    'https://github.com/anthropics/skills',
    'https://github.com/karpathy/autoresearch',
    'https://github.com/trailofbits/skills',
  ]) {
    const findings = validateManifest({ ...base, lineage: { ...base['lineage'], upstreamRepo: badRepo } }, 'adversary', TODAY)
    assert.ok(findings.some((f) => f.code === 'lineage'), `expected lineage finding for ${badRepo}`)
  }
})

test('profiles/model-rail-routing.json forbids frontier prose spells on cheap-rail (haiku) and routes cheap-rail strictly to $0 T0-cantrips', () => {
  const policy = loadModelRailPolicy()
  assert.equal(policy.schema, 'siso.model-rail-routing/1')
  assert.equal(classifyModelRail('claude-haiku-5-5', policy), 'cheap-rail')
  assert.equal(classifyModelRail('haiku', policy), 'cheap-rail')
  assert.equal(classifyModelRail('claude-opus-5-5', policy), 'frontier')
  assert.equal(classifyModelRail('gemini-4-neon', policy), 'frontier')
  assert.equal(classifyModelRail('unknown-tiny-model', policy), 'cheap-rail', 'unknown models fail closed to cheap-rail')

  const superintel = readJson<SpellRoutingManifest>(join(ROOT, 'spells/superintelligence/spell.json'))
  const bsDetector = readJson<SpellRoutingManifest>(join(ROOT, 'spells/bullshit-detector/spell.json'))
  const adversary = readJson<SpellRoutingManifest>(join(ROOT, 'spells/adversary/spell.json'))
  const blastRadius = readJson<SpellRoutingManifest>(join(ROOT, 'spells/blast-radius/spell.json'))

  // Cheap-rail (haiku): forbid frontier & cross-family prose spells, allow $0 T0-cantrip
  assert.equal(checkSpellRailCompatibility(superintel, 'claude-haiku-5-5', policy).allowed, false)
  assert.equal(checkSpellRailCompatibility(adversary, 'haiku', policy).allowed, false)
  assert.equal(checkSpellRailCompatibility(blastRadius, 'cheap-rail', policy).allowed, false)
  assert.equal(checkSpellRailCompatibility(bsDetector, 'claude-haiku-5-5', policy).allowed, true)

  // Frontier (opus / neon): allow all verified spells
  assert.equal(checkSpellRailCompatibility(superintel, 'claude-opus-5-5', policy).allowed, true)
  assert.equal(checkSpellRailCompatibility(superintel, 'gemini-4-neon', policy).allowed, true)
  assert.equal(checkSpellRailCompatibility(adversary, 'gemini-4-neon', policy).allowed, true)
  assert.equal(checkSpellRailCompatibility(bsDetector, 'claude-opus-5-5', policy).allowed, true)

  // Batch partition check on Haiku: ONLY T0-cantrip spells survive
  const batch = filterSpellsForModel([superintel, bsDetector, adversary, blastRadius], 'claude-haiku-5-5', policy)
  assert.equal(batch.rail, 'cheap-rail')
  assert.deepEqual(batch.allowed.map((r) => r.spellId), ['bullshit-detector'])
  assert.deepEqual(batch.blocked.map((r) => r.spellId).toSorted(), ['adversary', 'blast-radius', 'superintelligence'])
})

test('manifests/hub-disenchantment-triage.json is present, valid JSON, read-only ledger, with no personal paths', () => {
  const p = join(ROOT, 'manifests/hub-disenchantment-triage.json')
  assert.equal(existsSync(p), true)
  const raw = readFileSync(p, 'utf8')
  assert.equal(/\/(?:home|Users)\/[A-Za-z0-9._-]+\//.test(raw), false, 'no personal absolute path in triage manifest')
  const triage = JSON.parse(raw)
  assert.equal(triage.schema, 'siso.hub-disenchantment-triage/1')
  assert.equal(triage.readOnlyAudit, true)
  assert.equal(triage.summary.registrySkillsTotal, 327)
  assert.equal(triage.summary.thirdPartyShaPinnedUntouchedTotal, 112)
  assert.equal(triage.draftedHighAlphaGems.length, 8)
})
