// siso-oss-check: fail-closed (exit 1) OSS publish gate for git trees, history, and plain dirs.
// Checks: secrets, emails, personal paths, R2 IDs, gitmodules, private-term deny list (obfuscated + binary + split),
// public IPv4, phones, LICENSE/README, size caps, license traps. Read-only (--no-optional-locks, hooks/fsmonitor off).
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { findSecrets, isRecord, parseJson, redact, SECRET_RULES, sha256 } from '../packages/contract/contract.api.ts'
import { mayGrant, type Artifact } from '../packages/formal/cores.api.ts'
import { resolveNativeBinary } from '../packages/host/native-bin.api.ts'
import { LIMITS as KIT_LIMITS } from '../packages/kit/index.ts'
import { isManifest, licenseFindings, licenseLines } from '../packages/radar/license-deny.api.ts'

export const RULES = ['secret', 'email', 'personal-path', 'r2-id', 'gitmodules', 'private-term', 'ip-address', 'phone', 'missing-license', 'missing-readme',
  'large-file', 'total-size', 'unscanned', 'license', 'stale-accept'] as const
export type Rule = (typeof RULES)[number]
export interface Finding { readonly rule: Rule; readonly where: string; readonly line: number; readonly hint: string }
/** What a finding of each rule says of the artifact. A new rule does not compile until it is named here. */
const SAYS: Readonly<Record<Rule, keyof Artifact>> = {
  'missing-license': 'publicOss', 'missing-readme': 'publicOss', license: 'publicOss', 'large-file': 'publicOss', 'total-size': 'publicOss',
  'private-term': 'privateVault', 'personal-path': 'privateVault', 'r2-id': 'privateVault', 'ip-address': 'privateVault',
  email: 'complianceFenced', phone: 'complianceFenced', secret: 'secretHit', gitmodules: 'unscanned', unscanned: 'unscanned', 'stale-accept': 'unscanned',
}
/** May what has these findings go out to the public? The proved rule (packages/formal/secret-egress-core) says so. No rule here looks for a live system. */
export function mayLeave(findings: readonly Finding[]): boolean {
  const said = new Set(findings.map((f) => SAYS[f.rule]))
  return mayGrant('ALLOW_PUBLIC_EGRESS', { publicOss: !said.has('publicOss'), privateVault: said.has('privateVault'),
    complianceFenced: said.has('complianceFenced'), liveFrozen: false, secretHit: said.has('secretHit'), unscanned: said.has('unscanned') })
}
export interface Limits { readonly maxFileBytes: number; readonly maxTotalBytes: number }
export const LIMITS: Limits = { maxFileBytes: KIT_LIMITS.blobBytes, maxTotalBytes: KIT_LIMITS.repoBytes }

const EMAIL = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@((?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24})(?![A-Za-z0-9-])/g
// .local is the machine's own network (RFC 6762): no mail can be sent there
const RESERVED = /(?:^|\.)(?:invalid|test|example|localhost|local)$|(?:^|\.)example\.(?:com|net|org)$/
// file names (icon@2x.png) and systemd template instances (app@blue.service) look like addresses but are not
const FILE_EXT = /\.(?:png|jpe?g|gif|svg|webp|ico|avif|ts|tsx|js|mjs|cjs|jsx|json|css|scss|html?|txt|ya?ml|toml|lock|map|wasm|service|socket|timer|target|mount|path|slice|scope|swap)$/i

export function allowedEmail(local: string, domain: string): boolean {
  const d = domain.toLowerCase(), l = local.toLowerCase()
  return RESERVED.test(d) || l === 'noreply' || l === 'no-reply' || l === 'git' || d === 'users.noreply.github.com' ||
    FILE_EXT.test(`.${d.split('.').at(-1) ?? ''}`) || (d === 's.whatsapp.net' && /^\d+$/.test(l) && allowedPhone(l))
}
const redactEmail = (local: string, domain: string): string => `${local.slice(0, 1)}***@${domain.slice(0, 1)}***.${domain.split('.').at(-1) ?? ''}`

const MAIL_OBFUSCATED = /%40|[[({<]\s*at\s*[\])}>]/i
/** Both brackets are of one kind and no keyword opens them: a condition on a variable called `at` is code, not an address. */
const AT_WORD = /(?<!\b(?:if|while|for|switch|return|catch)\s*)(?:\s*\[\s*at\s*\]\s*|\s*\(\s*at\s*\)\s*|\s*\{\s*at\s*\}\s*|\s*<\s*at\s*>\s*)/gi
export const deobfuscateEmail = (s: string): string => safeDecode(s)
  .replace(AT_WORD, '@').replace(/\s*[[({<]\s*dot\s*[\])}>]\s*/gi, '.')

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`
const IPV4 = new RegExp(String.raw`(?<![\d.])(${OCTET}(?:\.${OCTET}){3})(?![\d.]*\d)`, 'g')
// RFC 6598 (100.64.0.0/10) is used by Tailscale meshes: allow only the network base literal (100.64.0.0) for SSRF CIDR filters,
// never real Tailscale host IPs (100.64.0.1..100.127.255.255).
export const ALLOWED_IPS: ReadonlySet<string> = new Set(['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9', '149.112.112.112', '208.67.222.222',
  '208.67.220.220', '1.2.3.4', '172.32.0.1', '100.64.0.0'])
export function allowedIp(ip: string): boolean {
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number)
  return ALLOWED_IPS.has(ip) || a === 0 || a === 10 || a === 127 || a >= 224 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) || (a === 198 && (b === 18 || b === 19))
}
const PHONE = /(?<![\w+.:/-])(\+\d{1,3}(?:[\s.-]?\(\d{1,4}\))?(?:[\s.-]?\d{2,5}){2,5})(?![\w.:/-]*\d)|(?<![\w(])(\(\d{3}\)\s?\d{3}[\s.-]\d{4})(?!\w)/g
/** Numbers the regulators keep for films and samples, never given to anyone. UK (Ofcom): 020 7946 0xxx, 01632 960xxx, 0113 to 0118, 0121, 0131, 0141, 0151
 *  and 0161 496 0xxx, 0191 498 0xxx. Ireland (ComReg): 020 91x xxxx. A 0 kept after the country code, as in +44 (0)20, is the same number, and the
 *  London one may be half typed. */
const FICTION_PHONE = /^(?:440?(?:207946(?:0\d{0,3})?|1632960\d{3}|1(?:1[3-8]|[2-6]1)4960\d{3}|1914980\d{3})|3530?2091\d{5})$/
export function allowedPhone(raw: string): boolean {
  const d = raw.replace(/\D/g, '')
  return d.length < 8 || d.length > 15 || /^\+20\d\d-\d\d-\d\d$/.test(raw) || /555/.test(d) || /7700900/.test(d) || FICTION_PHONE.test(d) ||
    /^(\d)\1+$/.test(d.slice(1)) || /^\+?1?(?:0123456789|1234567890)/.test(d)
}

// A home folder starts at the root: one inside a longer path is a folder of the repo that happens to be called home, not somebody's.
// After a dot or a closing brace it still counts, unless what follows is a source file, which is an import.
const PERSONAL = /(?:(?<![A-Za-z0-9_@*-])\/(?:home|Users)\/|[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)/g
export const PLACEHOLDER_USERS: ReadonlySet<string> = new Set(['runner', 'user', 'username', 'you', 'yourname', 'your-name', 'your_name', 'me', 'node', 'app', 'nobody', 'someone', 'example'])

const R2: readonly { readonly re: RegExp; readonly what: string }[] = [
  { re: /\b([0-9a-f]{32})\.r2\.cloudflarestorage\.com/gi, what: 'R2 account id in an endpoint' },
  { re: /\bpub-([0-9a-f]{32})\.r2\.dev\b/gi, what: 'R2 public bucket id' },
  { re: /(?:account[_-]?id|CF_ACCOUNT_ID|CLOUDFLARE_ACCOUNT_ID)["']?\s*[:=]\s*["']?([0-9a-f]{32})\b/gi, what: 'Cloudflare account id' },
  { re: /\.r2\.cloudflarestorage\.com\/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])/gi, what: 'R2 bucket in an endpoint path' },
]
const R2_BUCKET_LINE = /["']?bucket_name["']?\s*[:=]\s*["']([a-z0-9][a-z0-9-]{1,61}[a-z0-9])["']/gi
/** One repeated character (000…0, fff…f) is a placeholder, not an account. */
const placeholderId = (id: string): boolean => /^(.)\1*$/.test(id)

const LETTERS: Readonly<Record<string, string>> = { 'đ': 'd', 'Đ': 'd', 'ø': 'o', 'Ø': 'o', 'ł': 'l', 'Ł': 'l', 'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe', 'þ': 'th', 'Þ': 'th' }
const NON_ASCII = /[\u0080-\uffff]/ // by code unit, for it is asked of every form of every text: each half of a pair is past 0x7f too
/** Case- and accent-insensitive form (Øster Đam, oster dam and OSTER-DAM's letters all compare equal). */
export const fold = (s: string): string => (
  NON_ASCII.test(s)
    ? s.replace(/[đĐøØłŁßæÆœŒþÞ]/g, (c) => LETTERS[c] ?? c).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    : s.toLowerCase()
)
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const REGEX_SYNTAX = /[\\[\]()?*+|^${}]/
const foldRegex = (src: string): string => (NON_ASCII.test(src) ? src.replace(/\P{ASCII}/gu, (c) => fold(c)) : src)
/** `letters`: a plain term's folded letters and digits alone, for `mayHold`; null for a regex, whose matches nothing cheaper foretells. */
export interface DenyTerm { readonly label: string; readonly re: RegExp; readonly letters: string | null }
function compileDenyTerm(raw: string, label: string): DenyTerm {
  const slash = /^\/(.+)\/$/.exec(raw)
  if (slash !== null || REGEX_SYNTAX.test(raw)) {
    const src = foldRegex(slash !== null ? (slash[1] ?? '') : raw)
    let re: RegExp
    try { re = new RegExp(src, 'iu') } catch { throw new Error(`invalid regex deny ${label}`) }
    if (re.test('')) throw new Error(`empty-matching regex deny ${label}`)
    return { label, re, letters: null }
  }
  const letters = fold(raw).replace(/[\s_.-]+/g, '')
  return {
    label, letters: /^[a-z0-9]+$/.test(letters) ? letters : null,
    re: new RegExp(`(?<![\\p{L}\\p{N}])${fold(raw).split(/[\s_.-]+/).map(escapeRe).join('[\\s_.-]*')}(?![\\p{L}\\p{N}])`, 'u'),
  }
}
/** Plain terms are whole-word, case-, accent- and separator-folded; `/pattern/` or regex lines compile as `'iu'` RegExp (fail-closed on bad/empty regex). */
export const denyTerms = (terms: readonly string[]): DenyTerm[] =>
  terms.map((t) => t.trim()).filter((t) => t !== '' && !t.startsWith('#')).map((t, i) => compileDenyTerm(t, `term#${i + 1}`))

// Look-alike letters (Cyrillic and Greek) folded to the Latin letter they imitate; NFKC already folds full-width and
// mathematical letters.
const HOMOGLYPHS: Readonly<Record<string, string>> = {
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x',
  'і': 'i', 'ї': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ɡ': 'g', 'ӏ': 'l', 'ո': 'n', 'ս': 'u', 'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i',
  'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w',
}
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu
const safeDecode = (s: string): string => s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => { try { return decodeURIComponent(run) } catch { return run } })
const jsUnescape = (s: string): string => s
  .replace(/\\x([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
  .replace(/\\u\{([0-9A-Fa-f]{1,6})\}/g, (_m, h: string) => { const n = Number.parseInt(h, 16); return n <= 0x10FFFF ? String.fromCodePoint(n) : '' })
  .replace(/\\u([0-9A-Fa-f]{4})/g, (_m, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
  .replace(/&#x([0-9A-Fa-f]{1,6});|&#(\d{1,7});/g, (_m, h: string | undefined, d: string | undefined) => { const n = h === undefined ? Number(d) : Number.parseInt(h, 16); return n <= 0x10FFFF ? String.fromCodePoint(n) : '' })
/** 'glo' + 'bex', "glo" "bex", `glo${''}bex` and `${'glo'}${'bex'}`: adjacent string pieces joined, as the program sees them. */
const joinLiterals = (s: string): string => s.replace(/\$\{\s*(['"`])([^'"`]*)\1\s*\}/g, '$2').replace(/(['"`])\s*(?:\+\s*)?(['"`])/g, '')
/** camelCase and PascalCase words split, so a private name used as a prefix or suffix is still a whole word. */
const sepNum = (_m: string, a?: string, b?: string, c?: string, d?: string): string => (a === undefined ? `${c ?? ''} ${d ?? ''}` : `${a} ${b ?? ''}`)
const splitWords = (s: string): string => (!NON_ASCII.test(s)
  ? s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([A-Za-z])(\d)|(\d)([A-Za-z])/g, sepNum)
  : s.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').replace(/(\p{L})(\p{N})|(\p{N})(\p{L})/gu, sepNum))
const BASE64_RUN = /[A-Za-z0-9+/_-]{8,}={0,2}/g
const HEX_RUN = /(?:[0-9A-Fa-f]{2}[\s:,-]?){4,}/g
const printable = (t: string): boolean => t.length >= 4 && !t.includes('�') && /^[\p{L}\p{N}\p{P}\p{Zs}\p{S}\t\r\n]+$/u.test(t)
function hasCtrl(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] ?? 0
    if ((b < 0x20 && b !== 9 && b !== 10 && b !== 13) || b === 0x7f) return true
  }
  return false
}
/** Each base64 character's six bits. */
const SIXTH = new Uint8Array(128)
for (const digits of ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_']) {
  for (let i = 0; i < 64; i++) SIXTH[digits.charCodeAt(i)] = i
}
/** Whether text can start with this byte: no control byte, and none that UTF-8 never starts a character with. */
const startsText = (b: number): boolean => (b < 0x80 ? (b >= 0x20 && b !== 0x7f) || b === 9 || b === 10 || b === 13 : b >= 0xc2 && b <= 0xf4)
/** Whether a run of 8+ base64 characters can be text or gzip, by its first three bytes alone: most words of a program cannot. */
function mayHide(run: string): boolean {
  const n = (SIXTH[run.charCodeAt(0)] ?? 0) << 18 | (SIXTH[run.charCodeAt(1)] ?? 0) << 12 | (SIXTH[run.charCodeAt(2)] ?? 0) << 6 | (SIXTH[run.charCodeAt(3)] ?? 0)
  const a = n >> 16, b = (n >> 8) & 0xff, c = n & 0xff
  if (a === 0x1f && b === 0x8b) return true
  return startsText(a) && (a >= 0x80 || (startsText(b) && (b >= 0x80 || startsText(c))))
}
/** A base64 run's bytes as text: gunzipped when they are gzip (bounded), else read as UTF-8. */
function base64Text(run: string): string | null {
  if (!mayHide(run)) return null
  const raw = Buffer.from(run.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (raw[0] === 0x1f && raw[1] === 0x8b) { try { return gunzipSync(raw, { maxOutputLength: 1 << 20 }).toString('utf8') } catch { return null } }
  if (hasCtrl(raw)) return null
  return raw.toString('utf8')
}
/** Text hidden in base64 runs of 8+ characters (twice over, or gzipped) and in hex runs of 4+ bytes, when it is printable. */
function hiddenTexts(s: string, depth = 0): string[] {
  const out: string[] = []
  for (const m of s.matchAll(BASE64_RUN)) {
    const t = base64Text(m[0] ?? '')
    if (t !== null && printable(t)) out.push(t, ...(depth < 2 ? hiddenTexts(t, depth + 1) : []))
  }
  for (const m of s.matchAll(HEX_RUN)) {
    const hex = (m[0] ?? '').replace(/[^0-9A-Fa-f]/g, '')
    const t = Buffer.from(hex.length % 2 === 0 ? hex : hex.slice(0, -1), 'hex').toString('utf8')
    if (printable(t)) out.push(t)
  }
  return out
}
const LEET: Readonly<Record<string, string>> = { '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' }
/** What each ASCII character becomes; every other one stays. */
const asciiTable = (of: (c: string) => string): Uint8Array => Uint8Array.from({ length: 128 }, (_, i) => of(String.fromCharCode(i)).charCodeAt(0))
/** `s` with every ASCII character read through the table: over the bytes, not a call for each match. */
function mapped(s: string, table: Uint8Array): string {
  if (NON_ASCII.test(s)) {
    const units = Buffer.from(s, 'utf16le')
    for (let i = 0; i < units.length; i += 2) if (units[i + 1] === 0) units[i] = table[units[i] ?? 0] ?? units[i] ?? 0
    return units.toString('utf16le')
  }
  const bytes = Buffer.from(s, 'latin1')
  for (let i = 0; i < bytes.length; i++) bytes[i] = table[bytes[i] ?? 0] ?? 0
  return bytes.toString('latin1')
}
const LEET_I = asciiTable((c) => (c === '1' ? 'i' : LEET[c] ?? c)), LEET_L = asciiTable((c) => (c === '1' ? 'l' : LEET[c] ?? c))
/** Leet digits read as the letters they stand for; `1` is read as i or as l. */
const leet = (s: string, one: 'i' | 'l'): string => mapped(s, one === 'i' ? LEET_I : LEET_L)
/** "W o r d", "W.o.r.d" and "Wo-rd-ing": letters spaced, dotted or hyphenated apart joined back into the word. */
const stripSep = (m: string): string => m.replace(/[\s._·*-]+/g, '')
const joinLetters = (s: string): string => (!NON_ASCII.test(s)
  ? s.replace(/(?<![A-Za-z0-9])[A-Za-z](?:[\s._·*-]{1,3}[A-Za-z](?![A-Za-z0-9])){3,}/g, stripSep).replace(/([A-Za-z])[._·-]+(?=[A-Za-z])/g, '$1')
  : s.replace(/(?<![\p{L}\p{N}])\p{L}(?:[\s._·*-]{1,3}\p{L}(?![\p{L}\p{N}])){3,}/gu, stripSep).replace(/(\p{L})[._·-]+(?=\p{L})/gu, '$1'))
const ROT13 = asciiTable((c) => { const b = c <= 'Z' ? 65 : 97; return /[A-Za-z]/.test(c) ? String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b) : c })
const reversed = (s: string): string => (NON_ASCII.test(s) ? Array.from(s).toReversed().join('') : reversedAscii(s))
function reversedAscii(s: string): string {
  const bytes = Buffer.from(s, 'latin1'), n = bytes.length, out = Buffer.allocUnsafe(n)
  for (let i = 0; i < n; i++) out[n - 1 - i] = bytes[i] ?? 0
  return out.toString('latin1')
}
const legible = (t: string): string => (
  NON_ASCII.test(t)
    ? t.normalize('NFKC').replace(INVISIBLE, '').replace(/\P{ASCII}/gu, (c) => HOMOGLYPHS[c] ?? HOMOGLYPHS[c.toLowerCase()] ?? c)
    : t
)
const decode = (line: string): string => legible(joinLiterals(jsUnescape(safeDecode(legible(line)))))
export function normalizedForms(line: string): string[] {
  const decoded = decode(line)
  const leets = [leet(decoded, 'i'), leet(decoded, 'l')]
  const forms = [line, decoded, splitWords(decoded), reversed(decoded), mapped(decoded, ROT13), ...leets,
    ...[decoded, ...leets].map(joinLetters), ...hiddenTexts(line).map(legible)]
  return [...new Set(forms.map(fold))]
}

/** Every separator `splitWords`, `joinLetters` and a term's own pattern add, drop or pass over: they change nothing else, so with these gone
 *  a text, its split form and its joined form are one string. */
const SEPARATORS = /[\s._·*-]+/g
const LOWER_NO_SEPARATORS = asciiTable((c) => (/[\s._*-]/.test(c) ? '\0' : c.toLowerCase()))
function bare(s: string): string {
  if (NON_ASCII.test(s)) return fold(s).replace(SEPARATORS, '')
  const bytes = Buffer.from(s, 'latin1')
  let n = 0
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0, to = LOWER_NO_SEPARATORS[b] ?? 0
    if (to !== 0 || b === 0) bytes[n++] = to
  }
  return bytes.toString('latin1', 0, n)
}
/** Two letters for one character: read backwards, the letters are not the form's. */
const TWO_LETTERS = /[æÆœŒþÞ]/
interface Bare { readonly any: RegExp; readonly turned: RegExp }
const bares = new WeakMap<readonly DenyTerm[], Bare | null>()
/** The terms' letters, as they stand and also backwards and in rot13; null when a term is a regex. */
function bareTerms(deny: readonly DenyTerm[]): Bare | null {
  const known = bares.get(deny)
  if (known !== undefined) return known
  const all = deny.map((d) => d.letters).filter((l) => l !== null), one = (l: readonly string[]): RegExp => new RegExp([...new Set(l)].join('|'))
  const made = all.length < deny.length || all.length === 0 ? null
    : { any: one(all), turned: one(all.flatMap((l) => [l, reversed(l), mapped(l, ROT13)])) }
  bares.set(deny, made)
  return made
}
/** False only when no form of the text holds a term: most text needs none of its forms made. True says nothing yet. */
function mayHold(line: string, deny: readonly DenyTerm[]): boolean {
  const terms = bareTerms(deny)
  if (terms === null) return true
  const decoded = decode(line), text = bare(decoded)
  if (terms.turned.test(text) || terms.any.test(mapped(text, LEET_I)) || terms.any.test(mapped(text, LEET_L))) return true
  // An accented letter is turned by no rot13 but folds to one that is, so there the form itself is read.
  if (NON_ASCII.test(decoded) && (TWO_LETTERS.test(decoded) || terms.any.test(bare(mapped(decoded, ROT13))))) return true
  return (line !== decoded && terms.any.test(bare(line))) || hiddenTexts(line).some((t) => terms.any.test(bare(legible(t))))
}
const termsOf = (line: string, deny: readonly DenyTerm[]): DenyTerm[] => (mayHold(line, deny) ? termsIn(normalizedForms(line), deny) : [])

// One pass for "can any term be here at all?": the terms joined, without their word-boundary guards. A superset, so a
// miss is a miss for every term; only a hit pays for the per-term regexes.
const unions = new WeakMap<readonly DenyTerm[], RegExp>()
function termsIn(forms: readonly string[], deny: readonly DenyTerm[]): DenyTerm[] {
  let any = unions.get(deny)
  if (any === undefined) {
    const branches = deny.map((d) => `(?:${d.re.source.replace(/^\(\?<!\[[^\]]*\]\)|\(\?!\[[^\]]*\]\)$/g, '')})`)
    unions.set(deny, any = new RegExp(branches.join('|'), 'iu'))
  }
  const maybe = forms.filter((f) => any.test(f))
  return maybe.length === 0 ? [] : deny.filter((d) => maybe.some((f) => d.re.test(f)))
}

function wholeHasDeny(lines: readonly string[], deny: readonly DenyTerm[]): boolean {
  const joined = lines.map((l) => l.replace(LEAD, '')).join(' ')
  if (termsOf(joined, deny).length > 0) return true
  const rx = /(\p{L})-\s+(?=\p{L})/gu
  return rx.test(joined) && termsOf(joined.replace(rx, '$1'), deny).length > 0
}

const LEAD = /^\s*(?:\/\/+|#+|\*+|--|;+|>+|<!--)?\s*/
/** The forms of a line's tail joined to the next line's head (comment markers dropped): a term split across the break. */
export const joinedForms = (prev: string, cur: string): string[] => joinedTexts(prev, cur).flatMap(normalizedForms)
function joinedTexts(prev: string, cur: string): string[] {
  const tail = prev.slice(-120), head = cur.replace(LEAD, '').slice(0, 120)
  return [`${tail} ${head}`, ...(/-\s*$/.test(tail) ? [`${tail.replace(/-\s*$/, '')}${head}`] : [])]
}

/** Is position `at` inside a URL (user:pw@host or template user:${pw}@host userinfo, or a home-like path on some web host)? */
const inUrl = (line: string, at: number): boolean => (line.slice(0, at).split(/[\s"'`(<[,;=]/).at(-1) ?? '').includes('://')

const R2_HINT = /r2\.cloudflarestorage|r2\.dev|account[_-]?id|cf_account_id|cloudflare_account_id/i
const PERSONAL_HINT = /\/home\/|\/Users\/|Users\\/i
export function scanText(text: string, where: string, deny: readonly DenyTerm[], lineOffset = 0): Finding[] {
  const out: Finding[] = [], lines = text.split('\n'), hasR2Buckets = text.includes('r2_buckets')
  const maybeSecret = findSecrets(text).length > 0, maybeEmail = text.includes('@') || MAIL_OBFUSCATED.test(text)
  const maybeIp = /\d\.\d/.test(text), maybePhone = text.includes('+') || text.includes('(')
  const maybePersonal = PERSONAL_HINT.test(text), maybeR2 = R2_HINT.test(text)
  const denyActive = deny.length > 0 && (lines.length <= 4 || text.length > 200_000 || wholeHasDeny(lines, deny))
  if (!maybeSecret && !maybeEmail && !maybeIp && !maybePhone && !maybePersonal && !maybeR2 && !hasR2Buckets && !denyActive) return out
  let prev = '', prevHits: ReadonlySet<string> = new Set()
  for (const [i, line] of lines.entries()) {
    const ln = i + 1 + lineOffset
    if (line.length > 20_000) { if (maybeSecret) out.push(...scanLong(line, where, ln)); prev = ''; prevHits = new Set(); continue }
    if (maybeSecret) for (const h of findSecrets(line)) out.push({ rule: 'secret', where, line: ln, hint: `${h.what} (${redact(h.match)})` })
    if (maybeEmail && (line.includes('@') || MAIL_OBFUSCATED.test(line))) {
      const mailed = new Set<string>()
      for (const src of MAIL_OBFUSCATED.test(line) ? [line, deobfuscateEmail(line)] : [line]) for (const m of src.matchAll(EMAIL)) {
        const [local, domain] = [m[1] ?? '', m[2] ?? '']
        if (inUrl(src, m.index) || allowedEmail(local, domain) || mailed.has(redactEmail(local, domain))) continue
        mailed.add(redactEmail(local, domain)); out.push({ rule: 'email', where, line: ln, hint: redactEmail(local, domain) })
      }
    }
    if (maybeIp && /\d\.\d/.test(line)) for (const m of line.matchAll(IPV4)) {
      if (!allowedIp(m[1] ?? '')) out.push({ rule: 'ip-address', where, line: ln, hint: `${(m[1] ?? '').split('.')[0] ?? ''}.***` })
    }
    if (maybePhone && (line.includes('+') || line.includes('('))) for (const m of line.matchAll(PHONE)) {
      const raw = m[1] ?? m[2] ?? ''
      if (!allowedPhone(raw)) out.push({ rule: 'phone', where, line: ln, hint: `${raw.slice(0, 3)}***` })
    }
    if (maybePersonal && PERSONAL_HINT.test(line)) for (const m of line.matchAll(PERSONAL)) {
      const name = m[1] ?? ''
      if (PLACEHOLDER_USERS.has(name.toLowerCase()) || FILE_EXT.test(name) || inUrl(line, m.index)) continue
      out.push({ rule: 'personal-path', where, line: ln, hint: `${(m[0] ?? '').slice(0, -name.length)}${name.slice(0, 1)}***` })
    }
    if (maybeR2) for (const r of R2) for (const m of line.matchAll(r.re)) {
      const id = m[1] ?? ''
      if (!placeholderId(id)) out.push({ rule: 'r2-id', where, line: ln, hint: `${r.what} (${redact(id)})` })
    }
    if (hasR2Buckets) for (const m of line.matchAll(R2_BUCKET_LINE)) out.push({ rule: 'r2-id', where, line: ln, hint: `R2 bucket in an r2_buckets binding (${redact(m[1] ?? '')})` })
    if (denyActive) {
      const hits = new Set(termsOf(line, deny).map((d) => d.label))
      for (const label of hits) out.push({ rule: 'private-term', where, line: ln, hint: label })
      if (i > 0 && prev.trim() !== '' && line.trim() !== '') {
        for (const d of joinedTexts(prev, line).some((t) => mayHold(t, deny)) ? termsIn(joinedForms(prev, line), deny) : []) {
          if (hits.has(d.label) || prevHits.has(d.label)) continue
          out.push({ rule: 'private-term', where, line: ln, hint: `${d.label} (split across lines)` })
        }
      }
      prevHits = hits
    }
    prev = line
  }
  return out
}
/** A minified or generated line: secrets only (the other rules would drown in noise), still never skipped silently. */
const scanLong = (line: string, where: string, ln: number): Finding[] => findSecrets(line).map((h) => ({ rule: 'secret', where, line: ln, hint: `${h.what} (${redact(h.match)})` }))

const binary = (b: Uint8Array): boolean => b.subarray(0, 8000).includes(0)
/** A binary file is not skipped for private terms: its printable runs (4+ characters, as strings(1) reads them) are. */
function binaryFindings(body: Buffer, where: string, deny: readonly DenyTerm[]): Finding[] {
  if (deny.length === 0) return []
  const runs = body.toString('latin1').match(/[\x20-\x7e]{4,}/g) ?? []
  const hits = new Set<string>()
  for (const r of runs) for (const d of termsOf(r, deny)) hits.add(d.label)
  return [...hits].map((label) => ({ rule: 'private-term', where: `${where} (binary strings)`, line: 0, hint: label }))
}

const GIT_SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=off', '-c', 'log.showSignature=false']
function git(repo: string, args: readonly string[], input?: string): { status: number; out: Buffer; err: string } {
  const r = spawnSync('git', ['-C', repo, ...GIT_SAFE, ...args], { maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, ...(input === undefined ? {} : { input }) })
  return { status: r.status ?? -1, out: r.stdout, err: (r.stderr ?? Buffer.alloc(0)).toString('utf8') + (r.error ? r.error.message : '') }
}

interface TreeEntry { readonly mode: string; readonly type: string; readonly sha: string; readonly size: number; readonly path: string }
function lsTree(repo: string): TreeEntry[] | null {
  const r = git(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', 'HEAD'])
  if (r.status !== 0) return null
  return r.out.toString('utf8').split('\0').filter((x) => x !== '').map((rec) => {
    const tab = rec.indexOf('\t')
    const [mode = '', type = '', sha = '', size = '0'] = rec.slice(0, tab).split(/\s+/)
    return { mode, type, sha, size: size === '-' ? 0 : Number(size), path: rec.slice(tab + 1) }
  })
}

function catBlobs(repo: string, shas: readonly string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  if (shas.length === 0) return out
  const r = git(repo, ['cat-file', '--batch'], `${shas.join('\n')}\n`)
  const buf = r.out
  let off = 0
  while (off < buf.length) {
    const nl = buf.indexOf(10, off)
    if (nl < 0) break
    const [sha = '', type = '', size = '0'] = buf.subarray(off, nl).toString('utf8').split(' ')
    if (type === 'missing') { off = nl + 1; continue }
    const n = Number(size)
    out.set(sha, buf.subarray(nl + 1, nl + 1 + n))
    off = nl + 1 + n + 1
  }
  return out
}

const HISTORY_CACHE_SCHEMA = 'siso.oss-history-cache/1'
let cachedRuleSetSha: string | null = null
function ruleSetSha256(): string {
  if (cachedRuleSetSha !== null) return cachedRuleSetSha
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const secretSrc = SECRET_RULES.map((r) => `${r.id}:${r.re.source}:${r.re.flags}`).join('\n')
  cachedRuleSetSha = sha256(`${selfSrc}\0${secretSrc}`)
  return cachedRuleSetSha
}
function denyListSha256(deny: readonly DenyTerm[], exclude: ReadonlySet<string>): string {
  const terms = deny.map((d) => `${d.re.source}/${d.re.flags}`).join('\n')
  const excl = [...exclude].toSorted().join('\n')
  return sha256(`${terms}\0${excl}`)
}
interface OssCache { readonly commits: Set<string>; readonly blobs: Set<string> }
const shaList = (v: unknown): Set<string> => new Set(Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)) : [])
function readOssCache(file: string, denySha: string, rulesSha: string): OssCache {
  const empty = (): OssCache => ({ commits: new Set(), blobs: new Set() })
  if (!existsSync(file)) return empty()
  try {
    const r = parseJson(readFileSync(file, 'utf8'))
    if (!isRecord(r) || r['schema'] !== HISTORY_CACHE_SCHEMA || r['denyListSha256'] !== denySha || r['ruleSetSha256'] !== rulesSha) return empty()
    return { commits: shaList(r['cleanCommits']), blobs: shaList(r['cleanBlobs']) }
  } catch { return empty() }
}
function writeOssCache(file: string, denySha: string, rulesSha: string, c: OssCache): void {
  const body = { schema: HISTORY_CACHE_SCHEMA, denyListSha256: denySha, ruleSetSha256: rulesSha,
    cleanCommits: [...c.commits].toSorted(), cleanBlobs: [...c.blobs].toSorted() }
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `${JSON.stringify(body)}\n`) } catch (e) {
    if (!(e instanceof Error && 'code' in e && (e.code === 'EROFS' || e.code === 'EACCES' || e.code === 'EPERM'))) throw e
  }
}

/** Added lines of every commit on every ref, with the file and new-side line number they landed on. */
function historyFindings(
  repo: string, deny: readonly DenyTerm[], exclude: ReadonlySet<string> = new Set(), cache: OssCache | null = null,
): { findings: Finding[]; commits: number; cached: number; problem: string | null } {
  const findings: Finding[] = []
  const rev = git(repo, ['rev-list', 'HEAD'])
  if (rev.status !== 0) return { findings, commits: 0, cached: 0, problem: `git rev-list failed: ${rev.err.trim().slice(0, 200)}` }
  const allShas = rev.out.toString('utf8').split('\n').map((s) => s.trim()).filter((s) => s !== '')
  if (allShas.length === 0) return { findings, commits: 0, cached: 0, problem: null }
  const cleanSet = cache?.commits ?? new Set<string>()
  const uncached = allShas.filter((sha) => !cleanSet.has(sha))
  const cachedCount = allShas.length - uncached.length
  if (uncached.length === 0) return { findings, commits: allShas.length, cached: cachedCount, problem: null }
  const shaInput = `${uncached.join('\n')}\n`
  const dirty = new Set<string>()
  const meta = git(repo, ['log', '--no-walk=unsorted', '--stdin', '--format=%H%x1f%ae%x1f%ce%x1f%an%x1f%cn%x1f%B%x1e'], shaInput)
  if (meta.status !== 0) return { findings, commits: 0, cached: cachedCount, problem: `git log failed: ${meta.err.trim().slice(0, 200)}` }
  const records = meta.out.toString('utf8').split('\x1e').map((s) => s.trim()).filter((s) => s !== '')
  for (const rec of records) {
    const [sha = '', ae = '', ce = '', an = '', cn = '', body = ''] = rec.split('\x1f')
    const at = `commit ${sha.slice(0, 12)}`
    const before = findings.length
    for (const [who, addr, name] of [['author', ae, an], ['committer', ce, cn]] as const) {
      const [local = '', domain = ''] = addr.split('@')
      if (addr.includes('@') && !allowedEmail(local, domain)) findings.push({ rule: 'email', where: `${at} ${who}`, line: 0, hint: redactEmail(local, domain) })
      findings.push(...scanText(name, `${at} ${who}`, deny).map((f) => ({ ...f, line: 0 })))
    }
    findings.push(...scanText(body, `${at} message`, deny))
    if (findings.length > before) dirty.add(sha)
  }
  const log = git(repo, ['log', '--no-walk=unsorted', '--stdin', '-p', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', '--format=%x00commit %H'], shaInput)
  if (log.status !== 0) return { findings, commits: allShas.length, cached: cachedCount, problem: `git log -p failed: ${log.err.trim().slice(0, 200)}` }
  // -U0 hunks hold exactly <removed> '-' lines and <added> '+' lines: counting them keeps an added line that itself
  // starts with "++" or "@@" from being read as a header
  let commitFull = '', commit = '', file = '', next = 0, removed = 0, added = 0, hunkStart = 0
  let hunkLines: string[] = []
  const flushHunk = (): void => {
    if (hunkLines.length > 0 && file !== '' && !exclude.has(file)) {
      const hits = scanText(hunkLines.join('\n'), `history ${commit} ${file}`, deny, hunkStart - 1)
      if (hits.length > 0) { findings.push(...hits); dirty.add(commitFull) }
    }
    hunkLines = []
  }
  for (const line of log.out.toString('utf8').split('\n')) {
    if (removed > 0 || added > 0) {
      if (line.startsWith('-') && removed > 0) { removed -= 1; continue }
      if (line.startsWith('+') && added > 0) {
        added -= 1
        if (hunkLines.length === 0) hunkStart = next
        hunkLines.push(line.slice(1))
        next += 1
        if (added === 0) flushHunk()
        continue
      }
      if (line.startsWith('\\')) continue
      flushHunk()
      removed = 0
      added = 0
    }
    if (line.startsWith('\0commit ')) { flushHunk(); commitFull = line.slice(8).trim(); commit = commitFull.slice(0, 12); continue }
    if (line.startsWith('+++ ')) { flushHunk(); file = line === '+++ /dev/null' ? '' : line.slice(6); continue }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk !== null) {
      flushHunk()
      removed = hunk[1] === undefined ? 1 : Number(hunk[1])
      next = Number(hunk[2])
      added = hunk[3] === undefined ? 1 : Number(hunk[3])
    }
  }
  flushHunk()
  if (cache !== null) for (const sha of uncached) if (!dirty.has(sha)) cache.commits.add(sha)
  return { findings, commits: allShas.length, cached: cachedCount, problem: null }
}

export interface Report {
  readonly schema: 'siso.oss-check/1'
  readonly mode: 'git' | 'dir'
  readonly head: string | null
  readonly files: number
  readonly bytes: number
  readonly commitsScanned: number
  readonly commitsCached: number
  readonly findings: readonly Finding[]
  readonly counts: Readonly<Partial<Record<Rule, number>>>
  readonly manifests: number
  readonly notes: readonly string[]
  readonly accepted: number
  readonly ok: boolean
}
export interface Options {
  readonly deny?: readonly string[]; readonly limits?: Limits; readonly contentOnly?: boolean
  readonly history?: boolean; readonly exclude?: readonly string[]; readonly cache?: boolean; readonly accept?: readonly string[]
  /** `<commit>:<line>` of private words in old commit messages, from the private accept.txt. */
  readonly oldWords?: ReadonlySet<string>
}

interface FileBody {
  readonly path: string; readonly size: number; readonly body: Buffer | null; readonly link: boolean; readonly submodule: boolean; readonly sha?: string
}

function walk(root: string): FileBody[] {
  const out: FileBody[] = []
  const visit = (rel: string): void => {
    for (const name of readdirSync(rel === '' ? root : join(root, rel)).toSorted()) {
      if (name === '.git' || name === 'node_modules') continue
      const r = rel === '' ? name : `${rel}/${name}`
      const abs = join(root, r)
      const st = lstatSync(abs)
      if (st.isDirectory()) visit(r)
      else if (st.isSymbolicLink()) out.push({ path: r, size: 0, body: Buffer.from(readlinkSync(abs)), link: true, submodule: false })
      else if (st.isFile()) out.push({ path: r, size: st.size, body: readFileSync(abs), link: false, submodule: false })
    }
  }
  visit('')
  return out
}

const isGitRoot = (dir: string): boolean => {
  if (!existsSync(join(dir, '.git')) && process.env['GIT_DIR'] === undefined) return false // a plain folder: no git needed to know
  const r = git(dir, ['rev-parse', '--show-toplevel'])
  return r.status === 0 && resolve(r.out.toString('utf8').trim()) === realpathSync(dir)
}

export function check(target: string, opts: Options = {}): Report {
  const limits = opts.limits ?? LIMITS
  const deny = denyTerms(opts.deny ?? [])
  const root = realpathSync(target)
  // A deny file kept inside the repo (verify's canary list) is the one file allowed to hold its own terms.
  const excluded = new Set(opts.exclude ?? [])
  const findings: Finding[] = []
  let files: FileBody[]
  let head: string | null = null
  let mode: 'git' | 'dir' = 'dir'
  let commitsScanned = 0
  let commitsCached = 0, oldWords = 0
  const useCache = opts.cache !== false
  const denySha = useCache ? denyListSha256(deny, excluded) : '', rulesSha = useCache ? ruleSetSha256() : ''
  const cacheFile = join(root, '.out', 'oss-history-cache', `${denySha.slice(0, 12) || 'default'}.json`)
  let ossCache: OssCache | null = null, cacheDirty = false
  const tree = isGitRoot(root) ? lsTree(root) : null
  if (tree !== null) {
    mode = 'git'; head = git(root, ['rev-parse', 'HEAD']).out.toString('utf8').trim()
    ossCache = useCache ? readOssCache(cacheFile, denySha, rulesSha) : null
    const need = (e: TreeEntry): boolean => e.type === 'blob' && !excluded.has(e.path)
      && (e.mode === '120000' || isManifest(e.path) || !(ossCache?.blobs.has(e.sha) ?? false))
    const blobs = catBlobs(root, [...new Set(tree.filter(need).map((e) => e.sha))])
    files = tree.map((e) => ({ path: e.path, size: e.size, body: e.type === 'blob' ? (blobs.get(e.sha) ?? null) : null,
      link: e.mode === '120000', submodule: e.type === 'commit', sha: e.sha }))
  } else files = walk(root)
  let total = 0
  const blobClean = new Map<string, boolean>()
  for (const f of files) {
    total += f.size
    findings.push(...scanText(f.path, `${f.path} (path)`, deny).map((x) => ({ rule: x.rule, where: x.where, line: 0, hint: x.hint })))
    if (f.submodule) findings.push({ rule: 'gitmodules', where: f.path, line: 0, hint: 'a submodule (gitlink) entry' })
    if (f.path === '.gitmodules' || f.path.endsWith('/.gitmodules')) findings.push({ rule: 'gitmodules', where: f.path, line: 0, hint: 'CVE-2025-48384: submodule paths can write outside the clone on git clone --recursive' })
    if (f.size > limits.maxFileBytes) findings.push({ rule: 'large-file', where: f.path, line: 0, hint: `${Math.ceil(f.size / 1024)} KB > ${limits.maxFileBytes / 1024} KB` })
    if (f.body === null || excluded.has(f.path) || (!f.link && f.sha && blobClean.get(f.sha) === true)) continue
    const before = findings.length
    if (!f.link && binary(f.body)) findings.push(...binaryFindings(f.body, f.path, deny))
    else findings.push(...scanText(f.body.toString('utf8'), f.link ? `${f.path} (symlink target)` : f.path, deny))
    if (!f.link && f.sha) {
      const clean = findings.length === before; blobClean.set(f.sha, clean)
      if (clean && ossCache && !ossCache.blobs.has(f.sha)) { ossCache.blobs.add(f.sha); cacheDirty = true }
    }
  }
  const lic = licenseFindings(files)
  findings.push(...lic.findings)
  if (total > limits.maxTotalBytes) findings.push({ rule: 'total-size', where: '.', line: 0, hint: `${(total / 1024 / 1024).toFixed(2)} MB tracked > ${limits.maxTotalBytes / 1024 / 1024} MB` })
  if (opts.contentOnly !== true) {
    const top = new Set(files.filter((f) => !f.path.includes('/')).map((f) => f.path))
    if (!['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING'].some((n) => top.has(n))) findings.push({ rule: 'missing-license', where: '.', line: 0, hint: 'no LICENSE, LICENSE.md, LICENSE.txt or COPYING at the root' })
    if (!top.has('README.md')) findings.push({ rule: 'missing-readme', where: '.', line: 0, hint: 'no README.md at the root' })
  }
  if (mode === 'git' && opts.history !== false) {
    const prevCommits = ossCache?.commits.size ?? 0, h = historyFindings(root, deny, excluded, ossCache)
    if (ossCache && ossCache.commits.size !== prevCommits) cacheDirty = true
    commitsScanned = h.commits; commitsCached = h.cached
    if (h.problem !== null) findings.push({ rule: 'unscanned', where: 'history', line: 0, hint: h.problem })
    // before the duplicates go: an accepted commit never hides a new one with the same word
    const fresh = h.findings.filter((f) => !isOldWord(f, opts.oldWords))
    oldWords = h.findings.length - fresh.length
    const seen = new Set(findings.map((f) => `${f.rule}\0${f.hint}`))
    for (const f of fresh) { const key = `${f.rule}\0${f.hint}`; if (!seen.has(key)) { seen.add(key); findings.push(f) } }
  }
  if (ossCache && cacheDirty) writeOssCache(cacheFile, denySha, rulesSha, ossCache)
  // a report is published too: a private term inside a file path is replaced by its label
  const masked = deny.length === 0 ? findings : findings.map((f) => {
    let w = fold(f.where)
    if (!deny.some((d) => d.re.test(w))) return f
    for (const d of deny) w = w.replace(new RegExp(d.re.source, 'giu'), d.label)
    return { rule: f.rule, where: w, line: f.line, hint: f.hint }
  })
  return { schema: 'siso.oss-check/1', mode, head, files: files.length, bytes: total, commitsScanned, commitsCached,
    manifests: lic.manifests, notes: lic.notes, ...applyAccept(masked, opts.accept ?? [], oldWords) }
}

function applyAccept(masked: readonly Finding[], lines: readonly string[], oldWords: number) {
  // --accept excuses history findings (never the tree's) by exact line; a stale entry fails
  const acc = new Set(lines.map(acceptKey).filter((k) => k !== '' && !k.startsWith('#')))
  const kept = masked.filter((f) => !/^(commit|history) /.test(f.where) || !acc.delete(acceptKey(formatFinding(f))))
  const accepted = masked.length - kept.length + oldWords
  for (const k of acc) kept.push({ rule: 'stale-accept', where: 'accept', line: 0, hint: k })
  const counts: Partial<Record<Rule, number>> = {}
  for (const f of kept) counts[f.rule] = (counts[f.rule] ?? 0) + 1
  return { findings: kept, counts, accepted, ok: mayLeave(kept) }
}
const isOldWord = (f: Finding, old?: ReadonlySet<string>): boolean => {
  const at = f.rule === 'private-term' ? /^commit ([0-9a-f]{12}) message$/.exec(f.where) : null
  return at !== null && old !== undefined && old.has(`${at[1] ?? ''}:${f.line}`)
}
/** accept.txt: one `<commit>:<line>` a line, the commit in 12 or more hex digits; null when a line is anything else. */
export function readOldWords(text: string): Set<string> | null {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
  return lines.every((l) => /^[0-9a-f]{12,40}:[1-9]\d*$/.test(l)) ? new Set(lines.map((l) => l.replace(/^(.{12})[0-9a-f]*/, '$1'))) : null
}
const acceptKey = (l: string): string => l.replace(/^FAIL\s+/, '').replace(/\s+/g, ' ').trim()

export const formatFinding = (f: Finding): string => `FAIL ${f.rule.padEnd(15)} ${f.line > 0 ? `${f.where}:${f.line}` : f.where}  ${f.hint}`

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
function validReport(r: unknown, status: number, gitTarget: boolean): r is Report {
  if (!isRecord(r) || Object.keys(r).length !== 13 || r['schema'] !== 'siso.oss-check/1' || r['mode'] !== (gitTarget ? 'git' : 'dir')
    || (gitTarget ? typeof r['head'] !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r['head']) : r['head'] !== null)
    || !count(r['files']) || !count(r['bytes']) || !count(r['accepted']) || !count(r['manifests'])
    || !count(r['commitsScanned']) || !count(r['commitsCached']) || r['commitsCached'] > r['commitsScanned']
    || !Array.isArray(r['notes']) || !r['notes'].every((v: unknown) => typeof v === 'string')
    || !isRecord(r['counts']) || !Array.isArray(r['findings']) || r['ok'] !== (status === 0)) return false
  const counts = new Map<string, number>()
  for (const f of r['findings'] as unknown[]) {
    if (!isRecord(f) || Object.keys(f).length !== 4 || typeof f['where'] !== 'string' || typeof f['hint'] !== 'string' || !count(f['line'])
      || typeof f['rule'] !== 'string' || !RULES.some((rule) => rule === f['rule'])) return false
    counts.set(f['rule'], (counts.get(f['rule']) ?? 0) + 1)
  }
  return (counts.size === 0) === r['ok'] && Object.keys(r['counts']).length === counts.size
    && Object.entries(r['counts']).every(([rule, n]) => counts.get(rule) === n)
}

function scanNative(bin: string, target: string, history: boolean, cache: boolean, args: string[], sourceEnv: NodeJS.ProcessEnv): Report {
  const gitTarget = isGitRoot(realpathSync(target))
  const mode = history && gitTarget ? '--git-history' : '--tree'
  if (cache && gitTarget) args.push('--cache-dir', resolve(target, '.out/oss-native-cache'))
  const env = { ...sourceEnv }
  delete env['SISO_OSS_DENY_FILE'] // already forwarded as an explicit argument
  const r = spawnSync(bin, [mode, resolve(target), ...args, '--json'], { env, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 300_000 })
  if (r.error || (r.status !== 0 && r.status !== 1)) throw new Error(`siso-leak-scan failed (${r.status ?? 'no exit code'})`)
  let report: unknown
  try { report = parseJson(r.stdout) } catch { throw new Error('invalid siso-leak-scan JSON') }
  if (!validReport(report, r.status, gitTarget)) throw new Error('invalid siso-leak-scan report or exit code')
  return report
}

// --- CLI
export interface CliIo { out(s: string): void; err(s: string): void }
const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
const USAGE = `usage: siso-oss-check.ts [DIR | --repo DIR] [--engine auto|native|js] [--no-cache]
  [--deny-file FILE]... [--require-deny] [--accept FILE] [--json] [--content-only] [--no-history] [--max-file-kb N] [--max-total-mb N]
  DIR defaults to the current directory. Deny terms come from every --deny-file and $SISO_OSS_DENY_FILE (the private list
  lives outside the repo; a deny file inside it is not scanned). --require-deny exits 1 when no term is loaded.
  --accept FILE excuses the history findings whose FAIL lines it lists; a stale entry fails.
  An accept.txt beside $SISO_OSS_DENY_FILE excuses private words in old commit messages: one <commit>:<line> a line.
  Exit 0 = publishable, 1 = findings (fail closed), 2 = usage or unreadable.`

export function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env): number {
  let target = '.', json = false, contentOnly = false, history = true, requireDeny = false, cache = true
  let engine = env['SISO_OSS_CHECK_ENGINE'] ?? 'auto'
  const acceptFiles: string[] = [], nativeArgs: string[] = []
  const deny: string[] = []
  const denyFiles: string[] = [], accept: string[] = []
  const fromEnv = env['SISO_OSS_DENY_FILE'] ?? ''
  if (fromEnv !== '') denyFiles.push(fromEnv)
  const oldFile = fromEnv === '' ? '' : join(dirname(fromEnv), 'accept.txt')
  const oldWords = oldFile !== '' && existsSync(oldFile) ? readOldWords(readFileSync(oldFile, 'utf8')) : new Set<string>()
  if (oldWords === null) { io.err(`${oldFile} is not a list of <commit>:<line>`); return 2 }
  let limits: Limits = LIMITS
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    const val = (): string | null => { const v = argv[i + 1]; i += 1; return v === undefined || v.startsWith('--') ? null : v }
    if (a === '--json') json = true
    else if (a === '--engine') engine = val() ?? ''
    else if (a === '--content-only') contentOnly = true
    else if (a === '--no-history') history = false
    else if (a === '--no-cache') cache = false
    else if (a === '--require-deny') requireDeny = true
    else if (a === '--deny-file' || a === '--repo' || a === '--accept') {
      const p = val()
      if (p === null) { io.err(USAGE); return 2 }
      if (a === '--repo') target = p
      else if (a === '--deny-file') denyFiles.push(p)
      else try { acceptFiles.push(p); accept.push(...readFileSync(p, 'utf8').split('\n')) } catch { io.err(`cannot read ${p}`); return 2 }
    } else if (a === '--max-file-kb' || a === '--max-total-mb') {
      const n = Number(val())
      if (!Number.isSafeInteger(n) || n < 1) { io.err(USAGE); return 2 }
      nativeArgs.push(a, String(n))
      limits = a === '--max-file-kb' ? { ...limits, maxFileBytes: n * 1024 } : { ...limits, maxTotalBytes: n * 1024 * 1024 }
    } else if (a.startsWith('-')) { io.err(USAGE); return 2 } else target = a
  }
  if (!['auto', 'native', 'js'].includes(engine)) { io.err(USAGE); return 2 }
  for (const file of denyFiles) {
    try { deny.push(...readFileSync(file, 'utf8').split('\n')) } catch { io.err(`cannot read the deny file ${file}`); return 2 }
  }
  let terms: number
  try { terms = denyTerms(deny).length } catch (e) { io.err(`cannot compile deny file: ${(e as Error).message}`); return 2 }
  if (requireDeny && terms === 0) { io.err('siso-oss-check: --require-deny and no deny term loaded (give --deny-file or $SISO_OSS_DENY_FILE): the private-term rule would be off'); return 1 }
  const unsupported = contentOnly ? '--content-only' : oldWords.size ? 'accept.txt' : denyFiles.length > 1 ? 'multiple deny files'
    : acceptFiles.length > 1 ? 'multiple --accept files' : null
  let report: Report
  try {
    if (engine === 'native' && unsupported) throw new Error(`native engine does not support ${unsupported}`)
    const bin = engine === 'js' || unsupported ? null : resolveNativeBinary('siso-leak-scan', { env })
    if (bin) {
      for (const file of denyFiles) nativeArgs.push('--deny-file', resolve(file))
      // Auto uses the same acceptance rules across scanner releases with differing accept-file switches.
      if (engine === 'native') for (const file of acceptFiles) nativeArgs.push('--accept-file', resolve(file))
      report = scanNative(bin, target, history, cache, nativeArgs, env)
      if (engine === 'auto' && accept.length) report = { ...report, ...applyAccept(report.findings, accept, report.accepted) }
    } else {
      if (engine === 'native') throw new Error('siso-leak-scan unavailable')
      const exclude = denyFiles.map((f) => relative(realpathSync(target), resolve(f)))
        .filter((r) => r !== '' && !r.startsWith('..') && !r.startsWith('/')).map((r) => r.split('\\').join('/'))
      report = check(target, { deny, limits, contentOnly, history, exclude, cache, accept, oldWords })
    }
  } catch (e) { io.err(`cannot check ${target}: ${(e as Error).message}`); return 2 }
  if (json) io.out(JSON.stringify(report, null, 2))
  else {
    const head = report.head === null ? '' : ` @ ${report.head.slice(0, 12)}`
    const historyCounts = `${report.commitsScanned - report.commitsCached} commits scanned, ${report.commitsCached} cached`
    io.out(`siso-oss-check: ${relative(process.cwd(), resolve(target)) || '.'} (${report.mode}${head}): `
      + `${report.files} files, ${(report.bytes / 1024).toFixed(0)} KB, ${historyCounts}`)
    io.out(`  private-term: ${terms} deny term(s)${denyFiles.length === 0 ? ' (no --deny-file or $SISO_OSS_DENY_FILE: the rule is off)' : ''}`)
    for (const l of licenseLines(report)) io.out(l)
    for (const f of report.findings) io.out(formatFinding(f))
    io.out(report.ok ? `PASS: ${report.accepted > 0 ? `${report.accepted} accepted history finding(s) to squash before publishing` : 'nothing found that blocks publishing'}` : `FAIL: ${report.findings.length} findings (${Object.entries(report.counts).map(([k, v]) => `${k} ${v}`).join(', ')})`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2))
