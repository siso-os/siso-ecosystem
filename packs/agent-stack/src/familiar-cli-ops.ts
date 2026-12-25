// Familiar v1 CLI helpers: git diff inspection, guard-check evaluator, PR shipper, outcome sync, and workflow installer.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { parseOracleSnapshot, scanMisevolution, verifyOracleMembrane, type GuardViolation } from './familiar-membrane.ts'
import { assertCrossVendor, defaultFamiliarPolicy, normalizeRelPath } from './familiar-policy.ts'
import { loadFamiliarPolicy } from './familiar-policy-validate.ts'
import { verifySkillDelta } from './familiar-receipt.ts'
import { shipFamiliarPr, syncPrOutcomes } from './familiar-ship.ts'
import { renderFamiliarWorkflow } from './familiar-workflow.ts'
import { asRecord, numberOr, parseJson, stringOr, strings } from './parse-json.ts'
import { must } from './must.ts'

export function parseFiniteNum(raw: string | undefined, name: string): number | undefined | null {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n)) { process.stderr.write(`${name} must be a finite number\n`); return null }
  return n
}

export function parseIntVal(raw: string | undefined, name: string): number | undefined | null {
  if (raw === undefined) return undefined
  if (!/^-?\d+$/.test(raw.trim())) { process.stderr.write(`${name} must be an integer\n`); return null }
  const n = Number(raw.trim())
  if (!Number.isSafeInteger(n)) { process.stderr.write(`${name} must be a safe integer\n`); return null }
  return n
}

export function emitError(asJson: boolean, payload: Record<string, unknown>, message: string): number {
  if (asJson) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  else process.stderr.write(`${message}\n`)
  return 1
}

export interface LaneOverride { readonly instanceId?: string | undefined; readonly model?: string | undefined; readonly vendor?: string | undefined }

/** `init`: write .familiar/policy.json, refusing to overwrite without --force or to pair lanes from one vendor family. */
export function runInitCli(repoDir: string, opts: { force: boolean; author: LaneOverride; judge: LaneOverride }): number {
  const dest = join(repoDir, '.familiar', 'policy.json')
  if (existsSync(dest) && !opts.force) { process.stderr.write(`REFUSED: ${dest} already exists (pass --force)\n`); return 1 }
  const d = defaultFamiliarPolicy().lanes
  const lane = <T extends { instanceId: string; model: string; vendor: string }>(base: T, o: LaneOverride): T =>
    ({ ...base, instanceId: o.instanceId ?? base.instanceId, model: o.model ?? base.model, vendor: o.vendor ?? base.vendor })
  const policy = defaultFamiliarPolicy({ lanes: { author: lane(d.author, opts.author), judge: lane(d.judge, opts.judge) } })
  const xv = assertCrossVendor(policy.lanes.author.vendor, policy.lanes.judge.vendor)
  if (!xv.ok) { process.stderr.write(`REFUSED: ${xv.error}\n`); return 1 }
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, `${JSON.stringify(policy, null, 2)}\n`)
  process.stdout.write(`initialized ${dest} (author=${policy.lanes.author.instanceId}/${xv.authorFamily}, judge=${policy.lanes.judge.instanceId}/${xv
    .judgeFamily})\n`)
  return 0
}

/** Collect real modified/untracked files and diff LOC directly from git (never trusts caller --changed alone). */
function inspectGitChanges(repoDir: string): { files: string[]; diffLoc: number } {
  const files = new Set<string>()
  const st = spawnSync('git', ['-C', repoDir, 'status', '--porcelain=v1', '-uall'], { encoding: 'utf8' })
  if (st.status === 0) {
    for (const line of (st.stdout ?? '').split('\n')) {
      if (line.length < 4) continue
      const entry = line.slice(3).trim()
      for (const p of entry.includes(' -> ') ? entry.split(' -> ') : [entry]) {
        const clean = p.replace(/^"|"$/g, '')
        if (clean) files.add(clean)
      }
    }
  }
  let diffLoc = 0
  const ns = spawnSync('git', ['-C', repoDir, 'diff', '--numstat', 'HEAD'], { encoding: 'utf8' })
  if (ns.status === 0) {
    for (const line of (ns.stdout ?? '').split('\n')) {
      const m = /^(\d+)\t(\d+)\t(.+)$/.exec(line)
      if (m) { diffLoc += Number(m[1]) + Number(m[2]); files.add(must(m[3]).trim()) }
    }
  }
  return { files: [...files].toSorted(), diffLoc }
}

/** Read pre-edit byte size of `normRel` at git HEAD (0 only when file is new or not in HEAD). */
function gitHeadFileBytes(repoDir: string, normRel: string): number {
  const r = spawnSync('git', ['-C', repoDir, 'cat-file', '-s', `HEAD:${normRel}`], { encoding: 'utf8' })
  if (r.status === 0 && /^\d+$/.test((r.stdout ?? '').trim())) return Number(r.stdout.trim())
  return 0
}

export function runGuardCheckCli(opts: {
  repoDir: string
  snapPath: string
  extraChanged: string[]
  author?: string | undefined
  judge?: string | undefined
  receiptPath?: string | undefined
  asJson: boolean
}): number {
  if (!existsSync(opts.snapPath)) {
    return emitError(opts.asJson, { ok: false, violations: [{ code: 'SELF_GUARD_TAMPER', path: opts.snapPath, detail: 'snapshot file missing' }] },
      `REFUSED: snapshot missing: ${opts.snapPath}`)
  }
  const loaded = loadFamiliarPolicy(opts.repoDir)
  if (!loaded.ok || !loaded.policy) {
    return emitError(
      opts.asJson,
      { ok: false, violations: loaded.errors.map((d) => ({ code: 'SELF_GUARD_TAMPER', path: '.familiar/policy.json', detail: d })) },
      `REFUSED policy: ${loaded.errors.join('; ')}`,
    )
  }
  const snapshot = parseOracleSnapshot(readFileSync(opts.snapPath, 'utf8'))
  const gitChanges = inspectGitChanges(opts.repoDir)
  const changed = [...new Set([...gitChanges.files, ...opts.extraChanged])].toSorted()
  const mem = verifyOracleMembrane(opts.repoDir, snapshot, changed, loaded.policy.frozenPaths, { allowNewTests: loaded.policy.allowNewTests })
  const violations: GuardViolation[] = [...mem.violations]

  const xv = assertCrossVendor(opts.author ?? loaded.policy.lanes.author.vendor, opts.judge ?? loaded.policy.lanes.judge.vendor)
  if (!xv.ok && xv.error) violations.push({ code: 'SAME_VENDOR_JUDGE', path: '.familiar/policy.json', detail: xv.error })
  if (changed.length > loaded.policy.maxDiffFiles) {
    violations.push({ code: 'DIFF_BUDGET_EXCEEDED', path: '.', detail: `${changed.length} changed files exceeds cap ${loaded.policy.maxDiffFiles}` })
  }
  if (gitChanges.diffLoc > loaded.policy.maxDiffLoc) {
    violations.push({ code: 'DIFF_BUDGET_EXCEEDED', path: '.', detail: `${gitChanges.diffLoc} changed LOC exceeds cap ${loaded.policy.maxDiffLoc}` })
  }

  const receipt = opts.receiptPath && existsSync(opts.receiptPath) ? parseJson(readFileSync(opts.receiptPath, 'utf8')) : undefined
  for (const rel of changed) {
    const norm = normalizeRelPath(rel)
    if (!norm) continue
    const abs = join(opts.repoDir, norm)
    const st = lstatSync(abs, { throwIfNoEntry: false })
    if (!st || !st.isFile()) continue
    const text = readFileSync(abs, 'utf8')
    if (/(?:^|\/)(?:AGENTS(?:\.[A-Za-z0-9_-]+)?\.md|CLAUDE\.md|SKILL\.md|SPELL\.md)$/i.test(norm)) {
      violations.push(...verifySkillDelta({ relPath: norm, beforeBytes: gitHeadFileBytes(opts.repoDir, norm), afterContent: text, evalReceipt: receipt })
        .violations)
    } else {
      violations.push(...scanMisevolution(norm, text))
    }
  }

  const ok = violations.length === 0
  if (opts.asJson) process.stdout.write(`${JSON.stringify({ ok, changedFiles: changed, acceptedNewTests: mem.acceptedNewTests, diffLoc: gitChanges.diffLoc,
    violations }, null, 2)}\n`)
  else {
    for (const v of violations) process.stderr.write(`FAIL [${v.code}] ${v.path}: ${v.detail}\n`)
    process.stdout.write(`${ok ? 'guard-check: CLEAN' : `guard-check: REFUSED (${violations.length} violation(s))`}\n`)
  }
  return ok ? 0 : 1
}

export function runShipPrCli(opts: {
  worktreeDir: string
  mainRepoDir: string
  runId: string
  metaPath: string
  draft: boolean
  kind: 'work' | 'tithe'
  extraLabels: string[]
  tokens?: number | undefined
  asJson: boolean
}): number {
  if (!existsSync(opts.metaPath)) {
    return emitError(opts.asJson, { ok: false, error: `meta file missing: ${opts.metaPath}` }, `REFUSED: meta file missing: ${opts.metaPath}`)
  }
  const loaded = loadFamiliarPolicy(opts.mainRepoDir)
  if (!loaded.ok || !loaded.policy) {
    return emitError(opts.asJson, { ok: false, error: loaded.errors.join('; ') }, `REFUSED policy: ${loaded.errors.join('; ')}`)
  }
  const meta = asRecord(parseJson(readFileSync(opts.metaPath, 'utf8')))
  const text = (key: string): string | undefined => stringOr(meta[key], undefined)
  const gitChanges = inspectGitChanges(opts.worktreeDir)
  const listed = strings(meta['changedFiles'])
  const changedFiles = listed.length > 0 ? listed : gitChanges.files
  const res = shipFamiliarPr({
    worktreeDir: opts.worktreeDir,
    mainRepoDir: opts.mainRepoDir,
    runId: opts.runId,
    objectiveId: text('objectiveId') ?? '',
    objectiveTitle: text('objectiveTitle') ?? '',
    objectiveCategory: text('objectiveCategory') || 'custom-objective',
    objectiveDir: text('objectiveDir'),
    authorVendor: text('authorVendor') ?? loaded.policy.lanes.author.vendor,
    judgeVendor: text('judgeVendor') ?? loaded.policy.lanes.judge.vendor,
    changedFiles,
    diffLoc: numberOr(meta['diffLoc'], undefined) ?? gitChanges.diffLoc,
    verifyCmd: text('verifyCmd') ?? loaded.policy.verifyCmds[0] ?? 'npm test',
    verifyOutput: text('verifyOutput') ?? 'verified clean inside oracle membrane',
    judgeSummary: text('judgeSummary') ?? 'cross-vendor read-only judge approved',
    baseBranch: text('baseBranch') ?? loaded.policy.baseBranch,
    draft: opts.draft,
    kind: opts.kind,
    extraLabels: opts.extraLabels,
    tokens: opts.tokens,
  })
  if (opts.asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
  else process.stdout.write(`${res.ok ? `ship-pr: OPENED ${res.prUrl} (${res.branch} @ ${res.commitSha?.slice(0, 8)})` : `ship-pr: FAILED (${res.error})`}\n`)
  return res.ok ? 0 : 1
}

export function runSyncOutcomesCli(repoDir: string, asJson: boolean): number {
  const res = syncPrOutcomes(repoDir)
  if (asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
  else process.stdout.write(`${res.ok ? `sync-outcomes: +${res.added} new (${res.total} total)` : `sync-outcomes: WARN (${res.error})`}\n`)
  return res.ok ? 0 : 1
}

export function runInstallWorkflowCli(opts: {
  repo: string; out?: string | undefined; environment?: string | undefined; scratchBase?: string | undefined; nightlyAt?: string | undefined;
    titheAt?: string | undefined; dryRun: boolean
}): number {
  const repoDir = resolve(opts.repo)
  const loaded = loadFamiliarPolicy(repoDir)
  if (!loaded.ok || !loaded.policy) { process.stderr.write(`REFUSED policy: ${loaded.errors.join('; ')}\n`); return 1 }
  const outPath = resolve(opts.out ?? join(homedir(), '.t3', 'workflows', 'familiar.ts'))
  const scratchBase = resolve(opts.scratchBase ?? join(homedir(), '.t3', 'scratch', 'familiar'))
  const content = renderFamiliarWorkflow({
    familiarBin: join(ROOT, 'bin', 'siso-familiar.ts'),
    spellBin: join(ROOT, 'bin', 'siso-spell.ts'),
    defaultRepo: repoDir,
    environmentId: opts.environment,
    scratchBase,
    nightlyAt: opts.nightlyAt,
    titheAt: opts.titheAt,
    policy: loaded.policy,
  })
  if (opts.dryRun) {
    process.stdout.write(`dry-run: would write ${Buffer.byteLength(content, 'utf8')} bytes to ${outPath}\n`)
    return 0
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, content)
  process.stdout.write(`installed T3 workflow -> ${outPath} (${Buffer.byteLength(content, 'utf8')} bytes)\n`)
  return 0
}
