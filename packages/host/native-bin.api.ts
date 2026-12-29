import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { sha256 } from '../contract/contract.api.ts'

const overrides = {
  'siso-fast-cas': 'SISO_FAST_CAS_BIN',
  'siso-fast-gates': 'SISO_FAST_GATES_BIN',
  'siso-leak-scan': 'SISO_LEAK_SCAN_BIN',
  'siso-sqlcheck': 'SISO_SQLCHECK',
  'siso-pg-proxy': 'SISO_PG_PROXY_BIN',
  'siso-git-guard': 'SISO_GIT_GUARD_BIN',
  'siso-seam-xray': 'SISO_SEAM_XRAY_BIN',
  'siso-sandbox': 'SISO_SANDBOX_BIN',
}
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

/** Explicit paths take precedence over disabling discovery. Only missing implicit candidates are optional. */
export function resolveNativeBinary(tool: NativeTool, options: NativeOptions = {}): string | null {
  const env = options.env ?? process.env
  const override = options.binary ?? env[overrides[tool]]
  if (override !== undefined) return verify(resolve(override), options.expectedSha256)
  if (env['SISO_NATIVE_OFF'] === '1') return null
  const cache = options.cacheDir ?? env['SISO_NATIVE_BIN_DIR'] ?? join(homedir(), '.cache', 'siso-ecosystem', 'bin')
  const root = options.repoRoot ?? resolve(import.meta.dirname, '../..')
  for (const path of [resolve(cache, `${tool}-${process.platform}-${process.arch}`), resolve(root, 'crates', tool, 'target/release', tool)]) {
    if (lstatSync(path, { throwIfNoEntry: false })) return verify(path, options.expectedSha256)
  }
  return null
}
