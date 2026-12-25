// One-command, idempotent adoption of siso-agent-stack portable guides and Agent Kit (siso-kit) into one project.
// Validates every precondition before writing, preserves user content outside marker blocks, and verifies with doctor.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { exitFor, runCheck } from './check.ts'
import { inventory, receiptName } from './install-receipt.ts'
import { apply, checkTarget, plan, receiptFor, type Action, type Mode } from './install.ts'
import {
  ADOPT_SCHEMA, checkNoSymlinkPath, DEFAULT_INSTALL_DIR, isKitRole, KIT_ROLES, lstat,
  normalizeInstallDir, normalizeProjectName, planAgentsMd, POINTER_END, POINTER_START,
  pointerBlock, PROJECT_NAME_RE, readKitLockState, writeAtomic,
  type AdoptIssue, type AdoptOptions, type AdoptResult, type AgentsMdStep, type KitRole,
  type KitStep, type RunMode, type StackStep,
} from './adopt-agents.ts'
import { applyKit, inspectKit } from './adopt-kit.ts'
import { asRecord, parseJson, stringOr } from './parse-json.ts'

export {
  DEFAULT_INSTALL_DIR, KIT_ROLES, normalizeInstallDir, normalizeProjectName,
  POINTER_END, POINTER_START, pointerBlock,
  type AdoptOptions, type AdoptResult, type KitRole,
}

const EMPTY_COUNTS: StackStep['counts'] = { create: 0, update: 0, overwrite: 0, remove: 0, unchanged: 0, conflict: 0, blocked: 0 }

function countActions(actions: Action[]): StackStep['counts'] {
  const counts = { ...EMPTY_COUNTS }
  for (const a of actions) counts[a.kind] += 1
  return counts
}

const summarizeChanges = (actions: Action[]): StackStep['changes'] =>
  actions.filter((a) => a.kind !== 'unchanged').map((a) => ({ kind: a.kind, path: a.rel, ...(a.why ? { why: a.why } : {}) }))

const readPackageVersion = (root: string): string =>
  stringOr(asRecord(parseJson(readFileSync(join(root, 'package.json'), 'utf8')))['version'], '0.0.0')

function buildResult(
  mode: RunMode, target: string, installDir: string, installMode: Mode,
  stack: StackStep, agentsMd: AgentsMdStep, kit: KitStep, issues: AdoptIssue[], leakFound = false,
): AdoptResult {
  const exitCode: 0 | 1 | 2 = leakFound ? 2 : issues.length > 0 ? 1 : 0
  return { schema: ADOPT_SCHEMA, ok: exitCode === 0, exitCode, mode, target, installDir, installMode, stack, agentsMd, kit, issues }
}

export function runAdopt(opts: AdoptOptions): AdoptResult {
  const root = resolve(opts.root ?? ROOT), target = resolve(opts.target || '.')
  const installDir = normalizeInstallDir(opts.installDir ?? DEFAULT_INSTALL_DIR)
  const requestedMode: Mode = opts.mode ?? 'copy', role: KitRole = opts.role ?? 'client'
  if (!isKitRole(role)) throw new Error(`invalid --role ${JSON.stringify(role)}: expected ${KIT_ROLES.join('|')}`)
  if (opts.dryRun && opts.check) throw new Error('--check and --dry-run cannot be combined')
  if (opts.check && opts.force) throw new Error('--check takes no --force')
  const mode: RunMode = opts.check ? 'check' : opts.dryRun ? 'dry-run' : 'apply'
  const name = opts.name ?? normalizeProjectName(target)
  if (!PROJECT_NAME_RE.test(name)) throw new Error(`invalid --name "${name}": must match ${PROJECT_NAME_RE}`)
  const issues: AdoptIssue[] = []

  const sourceReport = runCheck(root, { creatorHashes: opts.creatorHashes ?? [] })
  const sourceExit = exitFor(sourceReport)
  if (sourceExit !== 0) {
    for (const i of sourceReport.issues) issues.push({ step: 'source', kind: i.leak ? 'leak' : 'error', path: i.where, message: i.msg })
    return buildResult(
      mode, target, installDir, requestedMode,
      { status: 'blocked', installDir, installMode: requestedMode, receipt: null, counts: { ...EMPTY_COUNTS }, changes: [] },
      { status: 'blocked', path: 'AGENTS.md', pointer: `${installDir}/AGENTS.stack.md`, note: 'stack source check failed' },
      { status: 'skipped', kitLockPresent: false, detail: 'skipped due to source check failure' },
      issues, sourceExit === 2,
    )
  }

  checkTarget(root, target)
  const pathErr = checkNoSymlinkPath(target, installDir)
  if (pathErr) {
    issues.push({ step: 'stack', kind: 'blocked', path: installDir, message: pathErr })
    return buildResult(
      mode, target, installDir, requestedMode,
      { status: 'blocked', installDir, installMode: requestedMode, receipt: null, counts: { ...EMPTY_COUNTS }, changes: [] },
      { status: 'blocked', path: 'AGENTS.md', pointer: `${installDir}/AGENTS.stack.md`, note: 'target path blocked' },
      { status: 'skipped', kitLockPresent: existsSync(join(target, 'kit.lock')), detail: 'skipped due to blocked target path' },
      issues,
    )
  }

  const kitPath = opts.kit ? resolve(opts.kit) : undefined, lock = readKitLockState(target)
  let kitStep: KitStep
  if (!kitPath) {
    kitStep = {
      status: 'skipped', kitLockPresent: lock.present,
      detail: lock.present
        ? 'kit.lock found; pass --kit <path-to-siso-ecosystem> to sync and doctor it'
        : 'no --kit provided; pass --kit <path-to-siso-ecosystem> to also stamp and verify Agent Kit (siso-kit)',
    }
  } else {
    const kitCli = join(kitPath, 'bin', 'siso-kit.ts')
    if (!lstat(kitCli)?.isFile()) {
      const msg = `missing siso-kit CLI at ${kitCli}`
      issues.push({ step: 'kit', kind: 'error', path: kitCli, message: msg })
      kitStep = { status: 'error', kitPath, kitLockPresent: lock.present, name, role, detail: msg }
    } else {
      kitStep = { status: 'ok', kitPath, kitLockPresent: lock.present, name, role, ...(opts.skills ? { skills: opts.skills } : {}), detail: '' }
    }
  }

  const portableDir = join(target, installDir), stackVersion = readPackageVersion(root)
  let installMode: Mode = requestedMode, receiptFile: string | null = null, receiptMatches = false
  let actions: Action[] = [], stackPlanError: string | null = null
  try {
    checkTarget(root, portableDir)
    const inv = inventory(portableDir)
    receiptFile = inv.receipt ? inv.name : null
    if (mode === 'check' && !opts.modeExplicit && inv.receipt) installMode = inv.receipt.mode
    actions = plan(root, portableDir, installMode, mode === 'check' ? false : Boolean(opts.force))
    receiptMatches = inv.text === `${JSON.stringify(receiptFor(stackVersion, installMode, actions), null, 2)}\n`
  } catch (err) {
    stackPlanError = err instanceof Error ? err.message : String(err)
  }

  let stackStep: StackStep, leakFound = false
  if (stackPlanError) {
    issues.push({ step: 'stack', kind: 'conflict', path: installDir, message: stackPlanError })
    stackStep = { status: 'conflict', installDir, installMode, receipt: receiptFile, counts: { ...EMPTY_COUNTS }, changes: [] }
  } else {
    const counts = countActions(actions), changes = summarizeChanges(actions)
    if (counts.blocked > 0 || counts.conflict > 0) {
      for (const c of changes.filter((x) => x.kind === 'blocked' || x.kind === 'conflict')) {
        issues.push({ step: 'stack', kind: c.kind === 'blocked' ? 'blocked' : 'conflict', path: `${installDir}/${c.path}`, message: c.why ?? c.kind })
      }
      stackStep = { status: counts.blocked > 0 ? 'blocked' : 'conflict', installDir, installMode, receipt: receiptFile, counts, changes }
    } else if (mode === 'check') {
      if (!receiptFile) issues.push({ step: 'stack', kind: 'missing', path: installDir, message: `missing install receipt in ${installDir}` })
      else if (!receiptMatches) issues.push({ step: 'stack', kind: 'drift', path: `${installDir}/${receiptFile}`,
        message: 'install receipt does not match current stack inventory' })
      for (const c of changes) issues.push({ step: 'stack', kind: c.kind === 'create' ? 'missing' : 'drift', path: `${installDir}/${c.path}`,
        message: c.why ?? c.kind })
      if (existsSync(join(portableDir, 'AGENTS.stack.md'))) {
        const installedReport = runCheck(portableDir, { creatorHashes: opts.creatorHashes ?? [] })
        const installedExit = exitFor(installedReport)
        if (installedExit !== 0) {
          if (installedExit === 2) leakFound = true
          for (const i of installedReport.issues) issues
            .push({ step: 'stack', kind: i.leak ? 'leak' : 'drift', path: `${installDir}/${i.where}`, message: i.msg })
        }
      }
      const status: StackStep['status'] = issues.every((i) => i.step !== 'stack') ? 'unchanged' : !receiptFile && counts.create === actions.length ? 'missing'
        : 'drift'
      stackStep = { status, installDir, installMode, receipt: receiptFile, counts, changes }
    } else {
      stackStep = { status: changes.length === 0 && receiptMatches ? 'unchanged' : receiptFile ? 'update' : 'create', installDir, installMode,
        receipt: receiptFile, counts, changes }
    }
  }

  const agentsPlan = planAgentsMd(target, installDir, mode, lock)
  if (agentsPlan.issue) issues.push(agentsPlan.issue)

  if (kitPath && kitStep.status !== 'error' && mode !== 'apply') {
    const res = inspectKit(kitPath, target, mode, lock, kitStep, { name, role, skills: opts.skills })
    kitStep = res.step
    issues.push(...res.issues)
  }
  if (mode !== 'apply' || issues.length > 0) {
    return buildResult(mode, target, installDir, installMode, stackStep, agentsPlan.step, kitStep, issues, leakFound)
  }

  apply(portableDir, installMode, stackVersion, actions)
  stackStep = { ...stackStep, status: stackStep.status === 'unchanged' ? 'unchanged' : stackStep.status === 'create' ? 'created' : 'updated',
    receipt: receiptName(portableDir) }
  let agentsStep = agentsPlan.step
  if (agentsPlan.writeContent !== undefined) {
    mkdirSync(target, { recursive: true })
    writeAtomic(join(target, 'AGENTS.md'), agentsPlan.writeContent)
    agentsStep = { ...agentsPlan.step, status: agentsPlan.step.status === 'create' ? 'created' : 'updated' }
  }
  if (kitPath && kitStep.status !== 'skipped') {
    const res = applyKit(kitPath, target, lock, kitStep, { name, role, skills: opts.skills, force: opts.force, noGit: opts.noGit })
    kitStep = res.step
    issues.push(...res.issues)
  }
  return buildResult(mode, target, installDir, installMode, stackStep, agentsStep, kitStep, issues)
}
