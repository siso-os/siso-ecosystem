import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { sha256 } from '../contract/contract.api.ts'
import { ecosystemNativeDir, nativeBinDirs } from '../scan/native-dirs.api.ts'

const overrides = {
  'siso-fast-cas': 'SISO_FAST_CAS_BIN',
  'siso-fast-gates': 'SISO_FAST_GATES_BIN',
  'siso-leak-scan': 'SISO_LEAK_SCAN_BIN',
  'siso-sqlcheck': 'SISO_SQLCHECK',
  'siso-pg-proxy': 'SISO_PG_PROXY_BIN',
  'siso-git-guard': 'SISO_GIT_GUARD_BIN',
  'siso-seam-xray': 'SISO_SEAM_XRAY_BIN',
  'siso-sandbox': 'SISO_SANDBOX_BIN',
  'siso-fact-index': 'SISO_FACT_INDEX_BIN',
  'siso-fast-graph': 'SISO_FAST_GRAPH_BIN',
  'siso-command-guard': 'SISO_COMMAND_GUARD_BIN',
}
/** The members of crates/Cargo.toml. Cargo builds them into crates/target, and every other crate into its own target. */
const workspaceMembers: ReadonlySet<string> = new Set(['siso-fast-cas', 'siso-fast-gates'])
export type NativeTool = keyof typeof overrides
export const nativeTools = Object.freeze(Object.keys(overrides) as NativeTool[])
export interface NativeOptions {
  readonly binary?: string | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly cacheDir?: string
  readonly repoRoot?: string
  readonly expectedSha256?: string
}

// Cache bytes' digests only. Re-read policy on every resolution, including for already verified binaries.
const hashes = new Map<string, { stamp: string; digest: string }>()
function digestOf(path: string): string {
  const s = statSync(path, { bigint: true })
  const stamp = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  const hit = hashes.get(path)
  if (hit?.stamp === stamp) return hit.digest
  const digest = sha256(readFileSync(path))
  hashes.set(path, { stamp, digest })
  return digest
}

function verify(path: string, expected?: string): string {
  if (!statSync(path).isFile()) throw new Error(`native binary is not a file: ${path}`)
  accessSync(path, constants.X_OK)
  const manifest = join(dirname(path), 'checksums.sha256')
  const pins = expected === undefined ? [] : [expected]
  if (lstatSync(manifest, { throwIfNoEntry: false })) {
    const matches: string[] = []
    for (const line of readFileSync(manifest, 'utf8').split(/\r?\n/)) {
      if (/^\s*(?:#|$)/.test(line)) continue
      const row = /^([\da-f]{64})\s+\*?(?:\.\/)?(.+)$/i.exec(line)
      if (!row) throw new Error('invalid checksums.sha256')
      if (row[2] === basename(path)) matches.push(row[1] ?? '')
    }
    if (matches.length !== 1) throw new Error(`expected one checksums.sha256 entry for ${basename(path)}`)
    pins.push(...matches)
  }
  if (pins.some((pin) => pin.toLowerCase() !== digestOf(path))) throw new Error(`SHA-256 mismatch for ${basename(path)}`)
  return path
}

/** Where a tool may be when nobody names it: the hydrated folders, Cargo's release build, then PATH for the two fast tools, whose names are
 *  ours alone. None when discovery is off. findFactIndexBin in packages/testloop looks in the same folders: its layer is below this one. */
function nativeCandidates(tool: NativeTool, options: NativeOptions): string[] {
  const env = options.env ?? process.env
  if (env['SISO_NATIVE_OFF'] === '1') return []
  const caches = options.cacheDir === undefined ? nativeBinDirs(env) : [...ecosystemNativeDir(env), options.cacheDir]
  const crates = resolve(options.repoRoot ?? resolve(import.meta.dirname, '../..'), 'crates')
  return [
    ...caches.map((dir) => resolve(dir, `${tool}-${process.platform}-${process.arch}`)),
    join(workspaceMembers.has(tool) ? crates : join(crates, tool), 'target/release', tool),
    ...(workspaceMembers.has(tool) ? (env['PATH'] ?? '').split(delimiter).filter((dir) => dir !== '').map((dir) => resolve(dir, tool)) : []),
  ]
}

/** Explicit paths take precedence over disabling discovery. Only missing implicit candidates are optional. */
export function resolveNativeBinary(tool: NativeTool, options: NativeOptions = {}): string | null {
  const env = options.env ?? process.env
  const override = options.binary ?? env[overrides[tool]]
  if (override !== undefined) return verify(resolve(override), options.expectedSha256)
  for (const path of nativeCandidates(tool, options)) {
    if (lstatSync(path, { throwIfNoEntry: false })) return verify(path, options.expectedSha256)
  }
  return null
}
