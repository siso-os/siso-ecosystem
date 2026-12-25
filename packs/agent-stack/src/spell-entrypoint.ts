// src/spell-entrypoint.ts — Validation and safe execution for additive spell.json "entrypoint" T0-cantrip buttons.
// Guarantees repo-relative containment (no ../ or symlink escapes), zero shell invocation, NODE_TEST_CONTEXT scrub,
// and structured exit-75 deopt JSON passthrough.
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { asRecord, tryParseJson } from './parse-json.ts'

export interface SpellEntrypoint {
  readonly bin: string
  readonly kind: 't0-cantrip'
  readonly timeoutMs?: number
  readonly abi?: string
  readonly defaultArgs?: readonly string[]
}

const SHELL_META_RE = /[;&|`$><\r\n\0]/
const SAFE_BIN_REL_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/
const ENTRYPOINT_KEYS = new Set(['bin', 'kind', 'timeoutMs', 'abi', 'defaultArgs'])

export function validateEntrypoint(ep: unknown): { code: string; msg: string }[] {
  const out: { code: string; msg: string }[] = []
  const bad = (msg: string) => out.push({ code: 'entrypoint', msg })
  if (typeof ep !== 'object' || ep === null || Array.isArray(ep)) return [{ code: 'entrypoint', msg: 'entrypoint must be a JSON object' }]
  const o = asRecord(ep)
  for (const k of Object.keys(o)) if (!ENTRYPOINT_KEYS.has(k)) bad(`unknown entrypoint key "${k}"`)
  if (o['kind'] !== 't0-cantrip') bad('entrypoint.kind must be "t0-cantrip"')
  if (typeof o['bin'] !== 'string' || !o['bin']) bad('entrypoint.bin must be a non-empty repo-relative path')
  else {
    const b = o['bin']
    if (b.startsWith('/') || b.startsWith('~') || b.includes('\\') || b.split('/').includes('..') || SHELL_META_RE.test(b) || !SAFE_BIN_REL_RE.test(b)) {
      bad(`entrypoint.bin "${b}" must be a safe repo-relative path without "..", leading "/", or shell metacharacters`)
    }
  }
  if (o['timeoutMs'] !== undefined && (typeof o['timeoutMs'] !== 'number' || !Number.isInteger(o['timeoutMs']) || o['timeoutMs'] < 1 || o['timeoutMs'] > 60_000)
  ) {
    bad('entrypoint.timeoutMs must be an integer in 1..60000')
  }
  if (o['abi'] !== undefined && (typeof o['abi'] !== 'string' || !o['abi'])) bad('entrypoint.abi must be a non-empty string')
  if (o['defaultArgs'] !== undefined) {
    if (!Array.isArray(o['defaultArgs']) || !o['defaultArgs'].every((a) => typeof a === 'string' && !SHELL_META_RE.test(a))) {
      bad('entrypoint.defaultArgs must be an array of safe strings')
    }
  }
  return out
}

/** Narrow parsed JSON to an entrypoint, or throw every reason it is not one. */
export function assertEntrypoint(ep: unknown): asserts ep is SpellEntrypoint {
  const errs = validateEntrypoint(ep)
  if (errs.length) throw new Error(errs.map((e) => e.msg).join('; '))
}

/** Resolve entrypoint.bin strictly inside root, refusing path traversal and symlink escapes. */
export function resolveSafeEntrypoint(root: string, ep: SpellEntrypoint): string {
  assertEntrypoint(ep)
  const absRoot = resolve(root)
  const absBin = resolve(absRoot, ep.bin)
  if (!absBin.startsWith(absRoot + sep)) throw new Error(`entrypoint.bin escapes spell root: ${ep.bin}`)
  if (!existsSync(absBin)) throw new Error(`entrypoint.bin not found: ${ep.bin}`)
  const realRoot = realpathSync(absRoot)
  const realBin = realpathSync(absBin)
  if (!realBin.startsWith(realRoot + sep)) throw new Error(`entrypoint.bin symlink escapes spell root: ${ep.bin}`)
  return realBin
}

function buildArgv(ep: SpellEntrypoint, args: Record<string, unknown>): string[] {
  const argv: string[] = [...(ep.defaultArgs ?? [])]
  if (Array.isArray(args['argv'])) {
    for (const item of args['argv']) {
      if (typeof item !== 'string' || item.includes('\0')) throw new Error('args.argv must contain clean strings')
      argv.push(item)
    }
  } else {
    if (Array.isArray(args['paths'])) {
      for (const p of args['paths']) if (typeof p === 'string') argv.push(p)
    } else if (typeof args['path'] === 'string') {
      argv.push(args['path'])
    }
    const skip = new Set(['argv', 'paths', 'path', 'cmd', 'cwd', 'proseOnly', 'timeoutMs'])
    for (const [k, v] of Object.entries(args)) {
      if (skip.has(k) || v === undefined || v === null) continue
      const flag = k.startsWith('--') ? k : `--${k}`
      if (typeof v === 'boolean') { if (v) argv.push(flag) }
      else if (Array.isArray(v)) { for (const x of v) argv.push(flag, String(x)) }
      else if (typeof v === 'object') argv.push(flag, JSON.stringify(v))
      else argv.push(flag, typeof v === 'string' ? v : JSON.stringify(v) ?? '')
    }
    if (Array.isArray(args['cmd']) && args['cmd'].length > 0) {
      argv.push('--', ...args['cmd'].map(String))
    }
  }
  const hasMeta = argv.includes('--schema') || argv.includes('--self-test') || argv.includes('--help')
  const sepIdx = argv.indexOf('--')
  const flagSlice = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv
  if (!hasMeta && !flagSlice.includes('--json')) {
    if (sepIdx >= 0) argv.splice(sepIdx, 0, '--json')
    else argv.push('--json')
  }
  return argv
}

export interface EntrypointExecResult {
  readonly id: string
  readonly root: string
  readonly executed: true
  readonly kind: 't0-cantrip'
  readonly bin: string
  readonly ok: boolean
  readonly exitCode: number
  readonly deopt?: true
  readonly deoptPacket?: unknown
  readonly fallbackSpell?: string
  readonly result?: unknown
  readonly stderr?: string
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

/** Execute a verified T0-cantrip entrypoint directly via node without a shell, scrubbing NODE_TEST_CONTEXT. */
export function executeEntrypoint(
  root: string,
  id: string,
  ep: SpellEntrypoint,
  args: Record<string, unknown>,
  opts: { env?: NodeJS.ProcessEnv | undefined; fallbackSpellMd?: string } = {},
): EntrypointExecResult {
  const t0 = performance.now()
  const absBin = resolveSafeEntrypoint(root, ep)
  const argv = buildArgv(ep, args)
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) }
  if (!env['PATH'] && process.env['PATH']) env['PATH'] = process.env['PATH']
  delete env['NODE_TEST_CONTEXT']
  const cwd = typeof args['cwd'] === 'string' && args['cwd'] ? resolve(args['cwd']) : resolve(root)
  const timeout = typeof args['timeoutMs'] === 'number' && Number.isInteger(args['timeoutMs']) && args['timeoutMs'] > 0
    ? Math.min(args['timeoutMs'], 60_000)
    : (ep.timeoutMs ?? 15_000)

  const res = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', absBin, ...argv], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 4 * 1024 * 1024,
  })
  const wallMs = Number((performance.now() - t0).toFixed(3))
  if (res.error) throw new Error(`entrypoint execution failed: ${res.error.message}`)
  const exitCode = res.status ?? 1
  const rawOut = (res.stdout ?? '').trim()
  const stderr = (res.stderr ?? '').trim()
  let parsed: unknown = rawOut
  const json = rawOut ? tryParseJson(rawOut) : undefined
  if (json !== undefined) parsed = json

  if (exitCode === 75) {
    return {
      id, root, executed: true, kind: 't0-cantrip', bin: ep.bin, ok: false, exitCode: 75,
      deopt: true, deoptPacket: parsed,
      ...(opts.fallbackSpellMd ? { fallbackSpell: opts.fallbackSpellMd } : {}),
      ...(stderr ? { stderr } : {}), wallMs, tokens: 0, costUsd: 0,
    }
  }
  return {
    id, root, executed: true, kind: 't0-cantrip', bin: ep.bin, ok: exitCode === 0, exitCode,
    result: parsed, ...(stderr ? { stderr } : {}), wallMs, tokens: 0, costUsd: 0,
  }
}
