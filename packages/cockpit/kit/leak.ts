// Leak scanner: refuses secrets, emails, phone numbers, credential paths and real creator names before anything
// leaves the machine (a brand.json, a rendered deck). A finding never echoes the value: `sample` is redacted.
// Creator names are matched by salted sha256 of tokens, the same scheme as a client's real-creators scan, so the
// list names nobody. Pass the client's own list with `--creator-hashes <path>` (it is read, never copied).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { asRecord, isStringArray, parseJson } from './parse-json.ts'

export type LeakKind = 'secret' | 'email' | 'phone' | 'credential-path' | 'creator'
export type Finding = { kind: LeakKind; rule: string; index: number; sample: string }
export type CreatorHashes = { salt: string; hashes: Set<string> }
export type ScanOptions = { creatorHashes?: CreatorHashes[] }

export const DEFAULT_SALT = 'creator-hash:'

const RULES: Array<{ kind: LeakKind; rule: string; re: RegExp }> = [
  { kind: 'secret', rule: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: 'secret', rule: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'secret', rule: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g },
  { kind: 'secret', rule: 'api-key-sk', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'secret', rule: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'secret', rule: 'google-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'secret', rule: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'secret', rule: 'url-credentials', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']+:[^\s/@"']+@/gi },
  {
    kind: 'secret',
    rule: 'assigned-secret',
    re: /\b(?:api[_-]?key|secret|token|passw(?:or)?d|bearer)\b["']?\s*[:=]\s*["']?[A-Za-z0-9_\-/+=.]{16,}/gi,
  },
  { kind: 'email', rule: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  { kind: 'phone', rule: 'e164', re: /\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,4}\b/g },
  { kind: 'phone', rule: 'nanp', re: /(?:\(\d{3}\)\s?|\b\d{3}[-.])\d{3}[-.]\d{4}\b/g },
  { kind: 'phone', rule: 'vn-mobile', re: /\b0[35789]\d{8}\b/g },
  { kind: 'credential-path', rule: 'credential-path', re: /(?:\.credentials\/|\.ssh\/id_|\.env(?:\.[a-z]+)?\b(?=["'\s<]))/g },
]

/** Pattern rules plus the creator-hash check: what a deck is scanned for before it is written. */
export const CHECK_COUNT = RULES.length + 1

const redact = (s: string) => (s.length <= 4 ? '[redacted]' : `${s.slice(0, 3)}…[${s.length} chars]`)

/** Lowercased runs of letters and digits, as a client's real-creators scan reads text. */
export const tokens = (text: string): string[] => text.toLowerCase().normalize('NFKD').match(/[a-z0-9]+/g) ?? []

export const hashToken = (salt: string, value: string) =>
  createHash('sha256').update(salt + value.trim().toLowerCase()).digest('hex')

export function loadCreatorHashes(path: string): CreatorHashes {
  const raw = asRecord(parseJson(readFileSync(path, 'utf8')))
  const hashes = raw['hashes']
  if (!isStringArray(hashes) || hashes.some((h) => !/^[0-9a-f]{64}$/.test(h))) {
    throw new Error(`creator hash list ${path}: expected { hashes: [sha256 hex, ...] }`)
  }
  return { salt: typeof raw['salt'] === 'string' ? raw['salt'] : DEFAULT_SALT, hashes: new Set(hashes) }
}

export function scanForLeaks(text: string, opts: ScanOptions = {}): Finding[] {
  const found: Finding[] = []
  for (const { kind, rule, re } of RULES) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) found.push({ kind, rule, index: m.index ?? 0, sample: redact(m[0]) })
  }
  const lists = opts.creatorHashes ?? []
  if (lists.length) {
    const toks = tokens(text)
    const candidates = new Set<string>(toks)
    for (let i = 0; i + 1 < toks.length; i++) {
      candidates.add(`${toks[i]} ${toks[i + 1]}`)
      candidates.add(`${toks[i]}-${toks[i + 1]}`)
      candidates.add(`${toks[i]}${toks[i + 1]}`)
    }
    for (const c of candidates) {
      for (const list of lists) {
        if (list.hashes.has(hashToken(list.salt, c))) {
          found.push({ kind: 'creator', rule: 'creator-hash', index: -1, sample: '[a real creator token]' })
        }
      }
    }
  }
  return found
}

export class LeakError extends Error {
  findings: Finding[]
  constructor(where: string, findings: Finding[]) {
    const kinds = [...new Set(findings.map((f) => `${f.kind}/${f.rule}`))].join(', ')
    super(`refused: ${where} holds ${findings.length} leak finding(s): ${kinds}`)
    this.name = 'LeakError'
    this.findings = findings
  }
}

/** Throws a LeakError (redacted) when the text holds anything that must not leave the machine. */
export function assertNoLeaks(where: string, text: string, opts: ScanOptions = {}): void {
  const findings = scanForLeaks(text, opts)
  if (findings.length) throw new LeakError(where, findings)
}
