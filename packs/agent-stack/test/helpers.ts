// Shared test helpers. Leak samples are assembled at runtime so no test file holds a literal secret, email or phone.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SALT, hashToken, type CreatorHashes } from '../src/leak.ts'

export const at = '@'
export const SAMPLES = {
  email: ['ops.lead', at, 'example-agency', '.com'].join(''),
  phoneE164: ['+84', ' 912', ' 345', ' 678'].join(''),
  phoneVn: ['09', '12345678'].join(''),
  phoneNanp: ['415', '-555', '-0134'].join(''),
  github: ['gh', 'p_', 'A'.repeat(36)].join(''),
  aws: ['AK', 'IA', 'Q'.repeat(16)].join(''),
  sk: ['sk', '-ant-', 'x'.repeat(30)].join(''),
  jwt: ['ey', 'J', 'a'.repeat(12), '.', 'b'.repeat(12), '.', 'c'.repeat(12)].join(''),
  pem: ['-----BEGIN ', 'RSA PRIVATE', ' KEY-----'].join(''),
  assigned: ['api', '_key', '=', 'Z'.repeat(24)].join(''),
  urlCreds: ['https://', 'user', ':', 'hunter2', at, 'host.example/x'].join(''),
  credPath: ['~/', '.creden', 'tials/', 'seat.json'].join(''),
}

/** A fictional creator, hashed like a client's real-creators list. Nobody real is named anywhere in this repo. */
export const FICTIONAL_CREATOR = 'Quillmoss Vantrell'
export function creatorList(): CreatorHashes {
  return { salt: DEFAULT_SALT, hashes: new Set([hashToken(DEFAULT_SALT, 'quillmoss'), hashToken(DEFAULT_SALT, 'vantrell')]) }
}
export function creatorListFile(): string {
  const dir = mkTmp('cyto-hashes-')
  const path = join(dir, 'hashes.json')
  writeFileSync(path, JSON.stringify({ hashes: [...creatorList().hashes] }))
  return path
}

// ---- throwaway directories: every installer test runs inside one, and they are all removed afterwards ----
import { cpSync, rmSync } from 'node:fs'
import { ROOT } from '../src/brand.ts'

const made: string[] = []
export function mkTmp(prefix = 'cyto-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
process.on('exit', () => cleanupTmp()) // belt and braces: every test process removes its throwaway dirs on the way out
export function cleanupTmp(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
}
/** A private copy of the stack source (boot file, clients, skills, package.json) that a test may break freely. */
export function copyStack(): string {
  const dir = mkTmp('cyto-stack-')
  for (const p of ['AGENTS.stack.md', 'package.json', 'clients', 'skills', 'packets']) cpSync(join(ROOT, p), join(dir, p), { recursive: true })
  return dir
}
