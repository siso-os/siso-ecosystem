// src/ci-stall-hooks.ts — Idempotent, fail-closed installer for SessionStart manual refresh + PreToolUse CI-stall guard hooks.
// Preserves all existing settings/hooks across Claude settings.json and Codex hooks.json; refuses symlinks and corrupt JSON.
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK } from './forge/forge-abi.ts'
import { listSubdirs } from './field-manual-scan.ts'
import { asRecord, parseJson } from './parse-json.ts'
import { reportError } from './report-error.ts'

export const REFRESH_HOOK_CMD = 'siso-field-manual --refresh-if-stale 3600 --quiet'
export const STALL_HOOK_CMD = 'siso-ci-stall-guard --hook'
export const STALL_HOOK_MATCHER = '^(Bash|mcp__t3-code__watch_pull_request|watch_pull_request)$'
// Claude: the nudge always exits 0, so a process per Bash call is pure cost (98 ms x ~7,500 calls/day on the Mini).
// Watch-tool calls match by name; Bash only when the command contains `gh` (the nudge fires on gh pr checks --watch,
// gh run watch and sleep-then-gh polls only). Codex keeps the single matcher: its hook schema has no `if`.
export const STALL_WATCH_MATCHER = '^(mcp__t3-code__watch_pull_request|watch_pull_request)$'
export const STALL_BASH_IF = 'Bash(*gh *)'

export type HookActionKind = 'update' | 'remove' | 'unchanged' | 'skip-missing' | 'refused'
export interface HookSyncAction {
  readonly path: string
  readonly kind: HookActionKind
  readonly applied: boolean
  readonly reason?: string
}

export interface HookSyncReport {
  readonly schema: typeof CAST_ABI_SCHEMA
  readonly ok: boolean
  readonly exitCode: number
  readonly scriptId: 'siso-ci-stall-guard'
  readonly mode: 'apply' | 'dry-run' | 'check' | 'remove'
  readonly counts: { readonly total: number; readonly changed: number; readonly unchanged: number; readonly refused: number; readonly skipped: number }
  readonly actions: readonly HookSyncAction[]
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

type HookEntry = { type?: string; command?: string; timeout?: number; if?: string }
type HookGroup = { matcher?: string; hooks?: HookEntry[] }

function hasCmd(groups: HookGroup[], cmd: string): boolean {
  return groups.some((g) => Array.isArray(g.hooks) && g.hooks.some((h) => h && h.command === cmd))
}

function stripCmd(groups: HookGroup[], cmd: string): { next: HookGroup[]; removed: boolean } {
  let removed = false
  const next: HookGroup[] = []
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) { next.push(g); continue }
    const kept = g.hooks.filter((h) => h?.command !== cmd)
    if (kept.length !== g.hooks.length) removed = true
    if (kept.length > 0) next.push({ ...g, hooks: kept })
  }
  return { next, removed }
}

function editHookConfig(
  doc: Record<string, unknown>,
  remove: boolean,
  target: 'claude' | 'codex' = 'claude',
): { changed: boolean; next: Record<string, unknown> } {
  const clone = asRecord(parseJson(JSON.stringify(doc)))
  const hooksObj = (clone['hooks'] && typeof clone['hooks'] === 'object' && !Array.isArray(clone['hooks'])
    ? clone['hooks']
    : {}) as Record<string, unknown>
  const sessionStart = Array.isArray(hooksObj['SessionStart']) ? (hooksObj['SessionStart'] as HookGroup[]) : []
  const preTool = Array.isArray(hooksObj['PreToolUse']) ? (hooksObj['PreToolUse'] as HookGroup[]) : []
  let changed = false

  if (remove) {
    const s = stripCmd(sessionStart, REFRESH_HOOK_CMD)
    const p = stripCmd(preTool, STALL_HOOK_CMD)
    if (s.removed) { hooksObj['SessionStart'] = s.next; changed = true }
    if (p.removed) { hooksObj['PreToolUse'] = p.next; changed = true }
  } else {
    if (!hasCmd(sessionStart, REFRESH_HOOK_CMD)) {
      sessionStart.push({ hooks: [{ type: 'command', command: REFRESH_HOOK_CMD, timeout: 5 }] })
      hooksObj['SessionStart'] = sessionStart
      changed = true
    }
    const want: HookGroup[] = target === 'codex'
      ? [{ matcher: STALL_HOOK_MATCHER, hooks: [{ type: 'command', command: STALL_HOOK_CMD, timeout: 5 }] }]
      : [
          { matcher: STALL_WATCH_MATCHER, hooks: [{ type: 'command', command: STALL_HOOK_CMD, timeout: 5 }] },
          { matcher: '^Bash$', hooks: [{ type: 'command', command: STALL_HOOK_CMD, timeout: 5, if: STALL_BASH_IF }] },
        ]
    const have = preTool.filter((g) => Array.isArray(g.hooks) && g.hooks.some((h) => h?.command === STALL_HOOK_CMD))
    // Only groups that hold nothing but the nudge are compared; an install from before this change (matcher with Bash,
    // no `if`) differs from `want`, so it is replaced. A shared group is left to stripCmd, which keeps the other hooks.
    if (JSON.stringify(have) !== JSON.stringify(want)) {
      const p = stripCmd(preTool, STALL_HOOK_CMD)
      hooksObj['PreToolUse'] = [...p.next, ...want]
      changed = true
    }
  }
  if (changed) clone['hooks'] = hooksObj
  return { changed, next: clone }
}

function discoverHookTargets(homeDir: string = homedir()): string[] {
  const out = new Set<string>()
  for (const rel of ['.claude/settings.json', '.claude-siso/settings.json', '.codex/hooks.json']) {
    const p = join(homeDir, rel)
    if (existsSync(p)) out.add(p)
  }
  const cfg = join(homeDir, '.config')
  for (const name of listSubdirs(cfg)) {
    if (name.startsWith('claude-')) {
      const p = join(cfg, name, 'settings.json')
      if (existsSync(p)) out.add(p)
    } else if (name.startsWith('codex-')) {
      const p = join(cfg, name, 'hooks.json')
      if (existsSync(p)) out.add(p)
    }
  }
  return [...out].toSorted()
}

function atomicWriteMode(target: string, content: string, mode: number): void {
  const tmp = `${target}.siso-hook-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', mode)
    writeSync(fd, content, 0, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmp, target)
  } catch (e) {
    if (fd !== null) { try { closeSync(fd) } catch (closeError) { reportError(`close ${tmp}`, closeError) } }
    try { rmSync(tmp, { force: true }) } catch (cleanupError) { reportError(`remove ${tmp}`, cleanupError) }
    throw e
  }
}

export function syncStallHooks(opts: {
  readonly homeDir?: string | undefined
  readonly targets?: readonly string[]
  readonly mode: 'apply' | 'dry-run' | 'check' | 'remove'
}): HookSyncReport {
  const t0 = performance.now()
  const targets = opts.targets && opts.targets.length > 0 ? opts.targets.map((p) => resolve(p)) : discoverHookTargets(opts.homeDir ?? homedir())
  const actions: HookSyncAction[] = []
  let changed = 0, unchanged = 0, refused = 0, skipped = 0

  for (const target of targets) {
    const name = basename(target)
    if (!['settings.json', 'hooks.json'].includes(name)) {
      actions.push({ path: target, kind: 'refused', applied: false, reason: 'only settings.json or hooks.json allowed' })
      refused++
      continue
    }
    if (!existsSync(target)) {
      actions.push({ path: target, kind: 'skip-missing', applied: false, reason: 'file does not exist' })
      skipped++
      continue
    }
    const lst = lstatSync(target)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      actions.push({ path: target, kind: 'refused', applied: false, reason: 'refusing symlink or non-regular file' })
      refused++
      continue
    }
    let parsed: unknown
    try {
      parsed = parseJson(readFileSync(target, 'utf8'))
    } catch (e) {
      actions.push({ path: target, kind: 'refused', applied: false, reason: `invalid JSON: ${(e as Error).message}` })
      refused++
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      actions.push({ path: target, kind: 'refused', applied: false, reason: 'root must be JSON object' })
      refused++
      continue
    }
    const res = editHookConfig(parsed as Record<string, unknown>, opts.mode === 'remove', target.endsWith('hooks.json') ? 'codex' : 'claude')
    if (!res.changed) {
      actions.push({ path: target, kind: 'unchanged', applied: false })
      unchanged++
      continue
    }
    const willWrite = opts.mode === 'apply' || opts.mode === 'remove'
    if (willWrite) atomicWriteMode(target, `${JSON.stringify(res.next, null, 2)}\n`, lst.mode & 0o777)
    actions.push({ path: target, kind: opts.mode === 'remove' ? 'remove' : 'update', applied: willWrite })
    changed++
  }

  const ok = refused === 0 && (opts.mode !== 'check' || changed === 0)
  return {
    schema: CAST_ABI_SCHEMA,
    ok,
    exitCode: ok ? EXIT_OK : EXIT_FAIL,
    scriptId: 'siso-ci-stall-guard',
    mode: opts.mode,
    counts: { total: targets.length, changed, unchanged, refused, skipped },
    actions,
    wallMs: Number((performance.now() - t0).toFixed(3)),
    tokens: 0,
    costUsd: 0,
  }
}
