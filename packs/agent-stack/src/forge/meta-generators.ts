// src/forge/meta-generators.ts — Forge engines: forgeNew, forgeEvolve (+ zombie/deopt GC). from-traces, from-ci and from-mcp build on forgeNew.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  atomicWriteFile, buildSpellDocs, DEFAULT_SAFE_BINS, EXIT_DEOPT, EXIT_FAIL, EXIT_OK, EXIT_USAGE,
  FORGE_SCHEMA, KEBAB_RE, readCastTelemetry, rebuildRegistryIndex, todayIso, verifyForgedBundle,
  type InputSchemaMap,
} from './forge-abi.ts'
import { emitBundleTestTs, emitHandlerRunTs, emitTemplateRunTs, parseCmdTemplate, type CompiledStep } from './emitters.ts'
import { must } from '../must.ts'
import { asRecord, parseJson } from '../parse-json.ts'

export interface ForgeNewOptions {
  readonly id: string; readonly title: string; readonly description?: string | undefined; readonly inputs: InputSchemaMap
  readonly cmdTemplate?: string | undefined; readonly steps?: readonly CompiledStep[]; readonly handlerFile?: string | undefined;
    readonly handlerSource?: string
  readonly outDir: string; readonly triggers?: readonly string[] | undefined; readonly targetCastMs?: number | undefined
  readonly savedTokensEst?: number | undefined; readonly savedWallMsEst?: number | undefined; readonly sampleInputs?: Record<string, unknown> | undefined
  readonly allowedBins?: ReadonlySet<string>; readonly force?: boolean | undefined
  readonly sourceMode?: 'new-template' | 'new-handler' | 'from-traces' | 'from-ci' | 'from-mcp'
  readonly traceSha256?: string; readonly extraMeta?: Record<string, unknown>; readonly binaries?: readonly string[]
}

export interface ForgeReceipt {
  readonly schema: typeof FORGE_SCHEMA; readonly ok: boolean; readonly exitCode: number
  readonly mode: 'new' | 'from-traces' | 'from-ci' | 'from-mcp' | 'evolve'
  readonly id?: string; readonly registered?: boolean; readonly bundleDir?: string; readonly files?: readonly string[]
  readonly verification?: ReturnType<typeof verifyForgedBundle>; readonly reason?: string
  readonly wallMs: number; readonly tokens: 0; readonly costUsd: 0; readonly details?: Record<string, unknown>
}

/** Scaffold, verify in isolation (--schema, --self-test, --dry-run, run.test.ts), and promote to <outDir>/spells/<id>/. */
export function forgeNew(opts: ForgeNewOptions): ForgeReceipt {
  const t0 = performance.now()
  const mode: ForgeReceipt['mode'] =
    opts.sourceMode === 'from-traces' ? 'from-traces'
      : opts.sourceMode === 'from-ci' ? 'from-ci'
        : opts.sourceMode === 'from-mcp' ? 'from-mcp' : 'new'
  const fail = (exitCode: number, reason: string, verification?: ReturnType<typeof verifyForgedBundle>): ForgeReceipt => ({
    schema: FORGE_SCHEMA, ok: false, exitCode, mode, id: opts.id, registered: false, reason,
    ...(verification ? { verification } : {}), wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  })
  if (!KEBAB_RE.test(opts.id) || opts.id.length > 64) return fail(EXIT_USAGE, `invalid id "${opts.id}": must be kebab-case <= 64 chars`)
  if (!opts.title || opts.title.length < 3 || opts.title.length > 96) return fail(EXIT_USAGE, 'title must be 3-96 chars')

  const outRoot = resolve(opts.outDir), finalDir = join(outRoot, 'spells', opts.id)
  if (existsSync(finalDir) && !opts.force) return fail(EXIT_USAGE, `spell "${opts.id}" already exists at ${finalDir} (pass --force to overwrite)`)

  const description = opts.description ?? opts.title
  const savedTokensEst = opts.savedTokensEst ?? 1200, savedWallMsEst = opts.savedWallMsEst ?? 3500, targetCastMs = opts.targetCastMs ?? 50
  let runSource = '', binaries: string[] = opts.binaries ? [...new Set(['node', ...opts.binaries])] : ['node'], exampleCmd = 'node run.ts --json'

  if (opts.handlerSource || opts.handlerFile) {
    let handlerSource = opts.handlerSource ?? ''
    if (!handlerSource && opts.handlerFile) {
      const absHandler = resolve(opts.handlerFile)
      if (!existsSync(absHandler)) return fail(EXIT_USAGE, `handler file missing: ${absHandler}`)
      handlerSource = readFileSync(absHandler, 'utf8')
    }
    runSource = emitHandlerRunTs({ id: opts.id, title: opts.title, description, inputs: opts.inputs, handlerSource, savedTokensEst, savedWallMsEst,
      extraMeta: opts.extraMeta })
    const sampleFlags = Object.entries(opts.inputs).filter(([, s]) => s.required).map(([k, s]) => `--${k} ${s.type === 'integer' ? '5' : 'sample'}`).join(' ')
    exampleCmd = `node run.ts ${sampleFlags}${sampleFlags ? ' ' : ''}--json`
  } else if (opts.steps && opts.steps.length > 0) {
    binaries = [...new Set(['node', ...opts.steps.map((s) => s.cmd)])]
    runSource = emitTemplateRunTs({ id: opts.id, title: opts.title, description, inputs: opts.inputs, steps: opts.steps, sampleInputs: opts.sampleInputs ?? {},
      savedTokensEst, savedWallMsEst, traceSha256: opts.traceSha256 })
    const sampleFlags = Object.entries(opts.sampleInputs ?? {}).map(([k, v]) => `--${k} ${String(v)}`).join(' ')
    exampleCmd = `node run.ts ${sampleFlags}${sampleFlags ? ' ' : ''}--json`
  } else if (opts.cmdTemplate) {
    let parsed: { steps: CompiledStep[]; binaries: string[] } | { reject: string }
    try { parsed = parseCmdTemplate(opts.cmdTemplate, opts.inputs, opts.allowedBins ?? DEFAULT_SAFE_BINS) } catch (e) {
      return fail(EXIT_USAGE, (e as Error).message) }
    if ('reject' in parsed) return fail(EXIT_USAGE, parsed.reject)
    binaries = [...new Set(['node', ...parsed.binaries])]
    runSource = emitTemplateRunTs({ id: opts.id, title: opts.title, description, inputs: opts.inputs, steps: parsed.steps,
      sampleInputs: opts.sampleInputs ?? {}, savedTokensEst, savedWallMsEst })
    const sampleFlags = Object.entries(opts.inputs).filter(([, s]) => s.required).map(([k]) => `--${k} sample.ts`).join(' ')
    exampleCmd = `node run.ts ${sampleFlags}${sampleFlags ? ' ' : ''}--json`
  } else return fail(EXIT_USAGE, 'must provide either --cmd-template or --handler-file')

  const testSource = emitBundleTestTs(opts.id, opts.inputs)
  const { spellMd, spellJson } = buildSpellDocs({
    id: opts.id, title: opts.title, description, triggers: opts.triggers ?? [opts.id.replaceAll('-', ' '), `run ${opts.id}`],
    binaries, targetCastMs, savedTokensEst, savedWallMsEst, inputs: opts.inputs, exampleCmd,
    falsifierSummary: 'Planted defect passes without non-zero exit, or OOD input fails to exit 75 with structured deopt packet.',
  }, todayIso())
  const forgeMeta = {
    schema: FORGE_SCHEMA, id: opts.id, description, tier: 'T0-cantrip', tokens: 0, costUsd: 0,
    sourceMode: opts.sourceMode ?? (opts.handlerFile || opts.handlerSource ? 'new-handler' : 'new-template'),
    forgedAt: new Date().toISOString(), inputs: opts.inputs, savedTokensEst, savedWallMsEst,
    ...(opts.traceSha256 ? { traceSha256: opts.traceSha256 } : {}),
  }

  const stageDir = mkdtempSync(join(tmpdir(), `siso-forge-stage-${opts.id}-`))
  try {
    writeFileSync(join(stageDir, 'run.ts'), runSource, { mode: 0o755 })
    writeFileSync(join(stageDir, 'run.test.ts'), testSource, 'utf8')
    writeFileSync(join(stageDir, 'SPELL.md'), spellMd, 'utf8')
    writeFileSync(join(stageDir, 'spell.json'), `${JSON.stringify(spellJson, null, 2)}\n`, 'utf8')
    writeFileSync(join(stageDir, 'forge.json'), `${JSON.stringify(forgeMeta, null, 2)}\n`, 'utf8')
    const verification = verifyForgedBundle(stageDir)
    if (!verification.ok) return fail(EXIT_FAIL, `verification refused registration: ${'reason' in verification ? verification.reason : 'unknown'}`,
      verification)
    mkdirSync(join(outRoot, 'spells'), { recursive: true })
    if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true })
    cpSync(stageDir, finalDir, { recursive: true })
    rebuildRegistryIndex(outRoot)
    const files = ['run.ts', 'run.test.ts', 'spell.json', 'SPELL.md', 'forge.json'].map((f) => join(finalDir, f))
    return { schema: FORGE_SCHEMA, ok: true, exitCode: EXIT_OK, mode, id: opts.id, registered: true, bundleDir: finalDir, files, verification,
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 }
  } finally { rmSync(stageDir, { recursive: true, force: true }) }
}

export interface EvolveScriptAudit {
  readonly id: string; readonly status: 'healthy' | 'zombie' | 'high-deopt' | 'failing'
  readonly action: 'keep' | 'retire-candidate' | 'repair-tier1-tier2' | 'investigate'
  readonly casts: number; readonly okCount: number; readonly deoptCount: number; readonly failCount: number
  readonly deoptRate: number; readonly meanWallMs: number; readonly totalWallMs: number
  readonly savedTokensEstTotal: number; readonly savedWallMsEstTotal: number; readonly lastCastTs: string | null; readonly archivedTo?: string
}

export function forgeEvolve(opts: { registryDir: string; id?: string | undefined; deoptThreshold?: number; minCastsForDeoptFlag?: number; gc?: boolean;
  dryRun?: boolean }) {
  const t0 = performance.now(), root = resolve(opts.registryDir), spellsDir = join(root, 'spells')
  const deoptThreshold = opts.deoptThreshold ?? 0.25, minCasts = opts.minCastsForDeoptFlag ?? 2
  const registeredIds = existsSync(spellsDir) ? readdirSync(spellsDir,
    { withFileTypes: true }).filter((d) => d.isDirectory() && KEBAB_RE.test(d.name)).map((d) => d.name).toSorted() : []
  const targetIds = opts.id ? registeredIds.filter((x) => x === opts.id) : registeredIds
  const telemetry = readCastTelemetry(root), audits: EvolveScriptAudit[] = [], gcArchived: string[] = []
  let totalCasts = 0, totalDeopts = 0, savedTokensTotal = 0, savedWallMsTotal = 0, actualWallMsTotal = 0

  for (const id of targetIds) {
    const fmetaPath = join(spellsDir, id, 'forge.json')
    const fmeta = existsSync(fmetaPath) ? asRecord(parseJson(readFileSync(fmetaPath, 'utf8'))) : {}
    const defTok = typeof fmeta['savedTokensEst'] === 'number' ? fmeta['savedTokensEst'] : 800
    const defMs = typeof fmeta['savedWallMsEst'] === 'number' ? fmeta['savedWallMsEst'] : 2500
    const rows = telemetry.filter((r) => r.id === id), casts = rows.length
    const okCount = rows.filter((r) => r.exitCode === 0).length
    const deoptCount = rows.filter((r) => r.deopt || r.exitCode === EXIT_DEOPT).length
    const failCount = rows.filter((r) => r.exitCode !== 0 && !r.deopt && r.exitCode !== EXIT_DEOPT).length
    const deoptRate = casts > 0 ? Number((deoptCount / casts).toFixed(4)) : 0
    const totalWall = rows.reduce((a, r) => a + (Number.isFinite(r.wallMs) ? r.wallMs : 0), 0)
    const meanWallMs = casts > 0 ? Number((totalWall / casts).toFixed(3)) : 0
    const savedTok = rows.reduce((a, r) => a + (r.exitCode === 0 ? (r.savedTokensEst ?? defTok) : 0), 0)
    const savedMs = rows.reduce((a, r) => a + (r.exitCode === 0 ? Math.max(0, (r.savedWallMsEst ?? defMs) - r.wallMs) : 0), 0)
    const lastCastTs = casts > 0 ? must(rows[rows.length - 1]).ts : null

    let status: EvolveScriptAudit['status'] = 'healthy', action: EvolveScriptAudit['action'] = 'keep'
    if (casts === 0) { status = 'zombie'; action = 'retire-candidate' }
    else if (casts >= minCasts && deoptRate >= deoptThreshold) { status = 'high-deopt'; action = 'repair-tier1-tier2' }
    else if (failCount > 0 && failCount / casts >= 0.25) { status = 'failing'; action = 'investigate' }

    let archivedTo: string | undefined
    if (opts.gc && (status === 'zombie' || status === 'high-deopt')) {
      const archiveDir = join(root, 'archive', id); archivedTo = archiveDir
      if (!opts.dryRun) {
        mkdirSync(join(root, 'archive'), { recursive: true })
        if (existsSync(archiveDir)) rmSync(archiveDir, { recursive: true, force: true })
        renameSync(join(spellsDir, id), archiveDir)
        atomicWriteFile(join(archiveDir, 'tombstone.json'),
          `${JSON.stringify({ id, status, action, archivedAt: new Date().toISOString(), casts, deoptRate }, null, 2)}\n`)
        gcArchived.push(id)
      }
    }
    totalCasts += casts; totalDeopts += deoptCount; savedTokensTotal += savedTok; savedWallMsTotal += savedMs; actualWallMsTotal += totalWall
    audits.push({ id, status, action, casts, okCount, deoptCount, failCount, deoptRate, meanWallMs, totalWallMs: Number(totalWall.toFixed(3)),
      savedTokensEstTotal: savedTok, savedWallMsEstTotal: Number(savedMs.toFixed(2)), lastCastTs, ...(archivedTo ? { archivedTo } : {}) })
  }
  if (gcArchived.length > 0) rebuildRegistryIndex(root)
  const notFound = Boolean(opts.id && targetIds.length === 0)
  return {
    schema: FORGE_SCHEMA, ok: !notFound, exitCode: notFound ? EXIT_USAGE : EXIT_OK, mode: 'evolve' as const,
    ...(opts.id ? { id: opts.id } : {}), ...(notFound ? { reason: `script "${opts.id}" not registered in ${root}` } : {}),
    summary: {
      totalScripts: audits.length, healthy: audits.filter((a) => a.status === 'healthy').length,
      zombies: audits.filter((a) => a.status === 'zombie').length, highDeopt: audits.filter((a) => a.status === 'high-deopt').length,
      failing: audits.filter((a) => a.status === 'failing').length, gcArchivedCount: gcArchived.length, gcArchived,
      totalCasts, totalDeopts, savedTokensTotal, savedWallMsTotal: Number(savedWallMsTotal.toFixed(2)),
      actualWallMsTotal: Number(actualWallMsTotal.toFixed(2)), estimatedUsdSaved: Number(((savedTokensTotal / 1_000_000) * 3.0).toFixed(5)),
    },
    audits, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0 as const, costUsd: 0 as const,
  }
}
