// src/bin-sync.ts — Idempotent executable shim sync for ~/.local/bin (#1 from NEON-SMS-5).
// Creates managed shims for canonical siso-agent-stack/bin/* + optional --extra-repo trees.
// Safety wall: NEVER clobbers unrelated user binaries; supports --dry-run, --apply, --prune-bak.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import { CAST_ABI_SCHEMA, EXIT_OK } from './forge/forge-abi.ts'

export const MANAGED_MARKER = '# managed-by: siso-bin-sync'

export interface BinSyncOptions {
  readonly targetDir?: string | undefined
  readonly sourceRepo?: string | undefined
  readonly extraRepos?: readonly string[]
  readonly apply?: boolean
  readonly pruneBak?: boolean
}

export type SyncActionKind = 'create' | 'update' | 'unchanged' | 'repair-dangling' | 'skip-unmanaged' | 'prune-bak' | 'prune-dangling'
export interface SyncAction {
  readonly name: string
  readonly targetPath: string
  readonly sourcePath?: string
  readonly kind: SyncActionKind
  readonly applied: boolean
  readonly reason?: string
}

export interface BinSyncReport {
  readonly schema: typeof CAST_ABI_SCHEMA
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly scriptId: 'siso-bin-sync'
  readonly mode: 'apply' | 'dry-run'
  readonly targetDir: string
  readonly counts: {
    readonly total: number
    readonly created: number
    readonly updated: number
    readonly unchanged: number
    readonly repairedDangling: number
    readonly skippedUnmanaged: number
    readonly prunedBak: number
    readonly prunedDangling: number
    readonly pendingChanges: number
  }
  readonly actions: readonly SyncAction[]
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

function discoverRepoBins(repoOrBinDir: string): { name: string; sourcePath: string; runner: 'node' | 'python3' | 'exec' }[] {
  const abs = resolve(repoOrBinDir)
  const binDir = existsSync(join(abs, 'bin')) && statSync(join(abs, 'bin')).isDirectory() ? join(abs, 'bin') : abs
  if (!existsSync(binDir)) return []
  const out: { name: string; sourcePath: string; runner: 'node' | 'python3' | 'exec' }[] = []
  for (const ent of readdirSync(binDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile()) continue
    const f = ent.name
    if (f.startsWith('.') || f.endsWith('.c') || f.endsWith('.h') || f.endsWith('.md') || f.endsWith('.json') || /\.test\./.test(f)) continue
    const sourcePath = join(binDir, f)
    if (f.endsWith('.ts') || f.endsWith('.mjs') || f.endsWith('.js')) {
      out.push({ name: f.replace(/\.(ts|mjs|js)$/, ''), sourcePath, runner: 'node' })
    } else if (f.endsWith('.py')) {
      out.push({ name: f.replace(/\.py$/, ''), sourcePath, runner: 'python3' })
    } else if (f.endsWith('.sh')) {
      out.push({ name: f.replace(/\.sh$/, ''), sourcePath, runner: 'exec' })
    } else {
      const mode = statSync(sourcePath).mode
      if ((mode & 0o111) !== 0) out.push({ name: f, sourcePath, runner: 'exec' })
    }
  }
  return out
}

function renderShim(sourcePath: string, runner: 'node' | 'python3' | 'exec'): string {
  const safePath = sourcePath.replaceAll('"', '\\"')
  const execLine = runner === 'node'
    ? `exec node --no-warnings=ExperimentalWarning "${safePath}" "$@"`
    : runner === 'python3'
      ? `exec python3 "${safePath}" "$@"`
      : `exec "${safePath}" "$@"`
  return `#!/usr/bin/env bash\n${MANAGED_MARKER}\n# source: ${sourcePath}\n${execLine}\n`
}

function isManagedShim(filePath: string): { managed: boolean; content?: string } {
  try {
    const content = readFileSync(filePath, 'utf8')
    return { managed: content.includes(MANAGED_MARKER), content }
  } catch { return { managed: false } }
}

/** Plan or apply idempotent executable shims in targetDir without clobbering unrelated user binaries. */
export function runBinSync(opts: BinSyncOptions = {}): BinSyncReport {
  const t0 = performance.now()
  const targetDir = resolve(opts.targetDir ?? join(homedir(), '.local', 'bin'))
  const apply = Boolean(opts.apply)
  const pruneBak = Boolean(opts.pruneBak)
  const repos = [opts.sourceRepo ?? ROOT, ...(opts.extraRepos ?? [])]

  // Deduplicate by shim name (first repo wins = canonical siso-agent-stack)
  const desired = new Map<string, { name: string; sourcePath: string; runner: 'node' | 'python3' | 'exec' }>()
  for (const r of repos) {
    for (const item of discoverRepoBins(r)) {
      if (!desired.has(item.name)) desired.set(item.name, item)
    }
  }

  if (apply) mkdirSync(targetDir, { recursive: true })
  const actions: SyncAction[] = []

  // 1. Sync canonical shims
  for (const item of desired.values()) {
    const targetPath = join(targetDir, item.name)
    const content = renderShim(item.sourcePath, item.runner)
    const st = lstatSync(targetPath, { throwIfNoEntry: false })
    if (!st) {
      if (apply) { writeFileSync(targetPath, content, { mode: 0o755 }); chmodSync(targetPath, 0o755) }
      actions.push({ name: item.name, targetPath, sourcePath: item.sourcePath, kind: 'create', applied: apply })
      continue
    }
    if (st.isSymbolicLink() && !existsSync(targetPath)) {
      if (apply) { unlinkSync(targetPath); writeFileSync(targetPath, content, { mode: 0o755 }); chmodSync(targetPath, 0o755) }
      actions.push({ name: item.name, targetPath, sourcePath: item.sourcePath, kind: 'repair-dangling', applied: apply, reason: 'replaced dangling symlink' })
      continue
    }
    if (st.isFile()) {
      const check = isManagedShim(targetPath)
      if (check.managed) {
        if (check.content === content) {
          actions.push({ name: item.name, targetPath, sourcePath: item.sourcePath, kind: 'unchanged', applied: false })
        } else {
          if (apply) { writeFileSync(targetPath, content, { mode: 0o755 }); chmodSync(targetPath, 0o755) }
          actions.push({ name: item.name, targetPath, sourcePath: item.sourcePath, kind: 'update', applied: apply })
        }
        continue
      }
    }
    actions.push({ name: item.name, targetPath, sourcePath: item.sourcePath, kind: 'skip-unmanaged', applied: false,
      reason: 'existing unmanaged binary preserved' })
  }

  // 2. Optional --prune-bak: clean *.bak* litter and dangling symlinks (never touches regular non-bak user binaries)
  //    Always: a managed shim whose source is gone (a retired command) is removed, never left to fail.
  if (existsSync(targetDir)) {
    for (const ent of readdirSync(targetDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      const p = join(targetDir, ent.name)
      const st = lstatSync(p, { throwIfNoEntry: false })
      if (!st) continue
      const source = st.isFile() && !desired.has(ent.name) ? readFileSync(p, 'utf8').match(/^# managed-by: siso-bin-sync\n# source: (.+)$/m)?.[1] : undefined
      if (source && !existsSync(source)) {
        if (apply) unlinkSync(p)
        actions.push({ name: ent.name, targetPath: p, kind: 'prune-dangling', applied: apply, reason: 'managed shim whose source is gone' })
      } else if (!pruneBak) continue
      else if (st.isSymbolicLink() && !existsSync(p)) {
        if (apply) unlinkSync(p)
        actions.push({ name: ent.name, targetPath: p, kind: 'prune-dangling', applied: apply, reason: 'dangling symlink' })
      } else if (st.isFile() && /\.bak(?:[._-].*)?$/i.test(basename(p))) {
        if (apply) unlinkSync(p)
        actions.push({ name: ent.name, targetPath: p, kind: 'prune-bak', applied: apply, reason: 'stale .bak litter file' })
      }
    }
  }

  const count = (k: SyncActionKind) => actions.filter((a) => a.kind === k).length
  const created = count('create'), updated = count('update'), unchanged = count('unchanged')
  const repairedDangling = count('repair-dangling'), skippedUnmanaged = count('skip-unmanaged')
  const prunedBak = count('prune-bak'), prunedDangling = count('prune-dangling')
  const pendingChanges = apply ? 0 : created + updated + repairedDangling + prunedBak + prunedDangling

  return {
    schema: CAST_ABI_SCHEMA, ok: true, exitCode: EXIT_OK, scriptId: 'siso-bin-sync',
    mode: apply ? 'apply' : 'dry-run', targetDir,
    counts: { total: actions.length, created, updated, unchanged, repairedDangling, skippedUnmanaged, prunedBak, prunedDangling, pendingChanges },
    actions, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  }
}
