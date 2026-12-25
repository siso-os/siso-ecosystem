#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-rail-route.ts — Executable CLI wrapper for src/cantrips/model-rail-routing.ts.
// Enforces Frontier-vs-Cheap-Rail spell routing: forbids frontier prose spells on cheap-rail loops.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from '../src/brand.ts'
import {
  checkSpellRailCompatibility,
  DEFAULT_POLICY_PATH,
  filterSpellsForModel,
  loadModelRailPolicy,
  type SpellRoutingManifest, isSpellRoutingManifest } from '../src/cantrips/model-rail-routing.ts'
import { listSpellIds } from '../src/spell-verify.ts'
import { parseJson } from '../src/parse-json.ts'

const USAGE = {
  schema: 'siso.cast-abi/1', ok: true, id: 'siso-rail-route', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  usage: [
    'siso-rail-route --model <name> --spell <id> [--source <root>] [--policy <path>] [--json]',
    'siso-rail-route --model <name> --all [--source <root>] [--policy <path>] [--json]',
    'siso-rail-route --self-test [--json]',
  ],
}

function loadManifest(source: string, id: string): SpellRoutingManifest | null {
  const p = join(resolve(source), 'spells', id, 'spell.json')
  if (!existsSync(p)) return null
  const manifest = parseJson(readFileSync(p, 'utf8'))
  if (!isSpellRoutingManifest(manifest)) throw new Error(`${p}: not a spell routing manifest (id, tier, mana.preferredModelClass)`)
  return manifest
}

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const policy = loadModelRailPolicy(DEFAULT_POLICY_PATH)
  const si = loadManifest(ROOT, 'superintelligence')
  const bs = loadManifest(ROOT, 'bullshit-detector')
  if (!si || !bs) {
    process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 1, reason: 'missing flagship spells', tokens: 0, costUsd: 0 })}\n`)
    return 1
  }
  const blockedOnCheap = !checkSpellRailCompatibility(si, 'claude-haiku-5-5', policy).allowed
  const allowedCantripOnCheap = checkSpellRailCompatibility(bs, 'claude-haiku-5-5', policy).allowed
  const allowedOnFrontier = checkSpellRailCompatibility(si, 'gemini-4-neon', policy).allowed
  const ok = blockedOnCheap && allowedCantripOnCheap && allowedOnFrontier
  process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok, exitCode: ok ? 0 : 1, blockedOnCheap, allowedCantripOnCheap, allowedOnFrontier,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
  return ok ? 0 : 1
}

export function main(argv: string[]): number {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`)
    return 0
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()
  let model = '', spell = '', all = false, source = ROOT, policyPath = DEFAULT_POLICY_PATH
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') continue
    if (a === '--all') { all = true; continue }
    if (a === '--model') model = argv[++i] ?? ''
    else if (a === '--spell') spell = argv[++i] ?? ''
    else if (a === '--source') source = argv[++i] ?? ROOT
    else if (a === '--policy') policyPath = argv[++i] ?? DEFAULT_POLICY_PATH
    else { console.error(`siso-rail-route: unknown arg ${a}`); return 2 }
  }
  if (!model || (!spell && !all)) {
    process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 2, reason: 'required: --model <name> and (--spell <id> | --all)', tokens: 0, costUsd: 0 })}\n`
    )
    return 2
  }
  const policy = loadModelRailPolicy(policyPath)
  if (all) {
    const manifests = listSpellIds(source).map((id) => loadManifest(source, id)).filter((m): m is SpellRoutingManifest => m !== null)
    const res = filterSpellsForModel(manifests, model, policy)
    process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok: true, model, rail: res.rail, allowedCount: res.allowed.length,
      blockedCount: res.blocked.length, allowed: res.allowed.map((r) => r.spellId), blocked: res.blocked.map((r) => ({ id: r.spellId, reason: r.reason })),
        tokens: 0, costUsd: 0 })}\n`)
    return 0
  }
  const m = loadManifest(source, spell)
  if (!m) {
    process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 2, reason: `spell "${spell}" not found under ${source}`, tokens: 0, costUsd: 0 })}\n`)
    return 2
  }
  const res = checkSpellRailCompatibility(m, model, policy)
  process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok: res.allowed, exitCode: res.allowed ? 0 : 1, ...res, tokens: 0, costUsd: 0 })}\n`)
  return res.allowed ? 0 : 1
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
