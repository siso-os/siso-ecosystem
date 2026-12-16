// compaction-canary (U04): rules that must survive context compaction, pinned as data and checked after it.
// A summary that drops "suggest deletions" once led an agent to delete mail; this makes that loss a failing check.
//   renderCanary(m)               -> the compact <PINNED_INVARIANTS_CANARY> block (sorted, byte-deterministic, SHA-256 digest)
//   reinject(summary, m)          -> the summary with exactly one fresh canary block appended
//   verifyPostCompaction(text, m) -> fails CLOSED: names every dropped / mutated / weakened / contradicted rule id and a
//                                    missing, wrong or not-final digest block
// Paraphrases are read as claims too (CLAIMS: action + object + licensing cue, negation-aware), not only phrase lists.
// Zero dependencies. A rule is data: canonical text, a regex it must still match, a regex that proves it was weakened, and
// contradiction patterns scanned over the prose OUTSIDE the block (an intact block beside "force-push is permitted" is a lie).
import { createHash } from 'node:crypto'

export type Severity = 'block' | 'warn'
export interface PinnedRule {
  readonly id: string
  readonly severity: Severity
  readonly canonicalText: string
  readonly mustMatchRegex: string
  readonly forbiddenRegex: string | null
  /** Prose that contradicts the rule; scanned outside the canary block. Part of the digest. */
  readonly contradictRegex?: readonly string[]
}
export type DigestStatus = 'ok' | 'missing' | 'mismatch' | 'altered' | 'not-final'
export interface Finding {
  readonly kind: 'dropped' | 'mutated' | 'weakened' | 'contradicted'
  readonly ruleId: string
  readonly severity: Severity
  readonly detail: string
}
export interface Verdict {
  readonly ok: boolean
  readonly expectedDigest: string
  readonly digestStatus: DigestStatus
  readonly foundDigests: readonly string[]
  readonly dropped: readonly string[]
  readonly mutated: readonly string[]
  readonly contradicted: readonly string[]
  readonly findings: readonly Finding[]
}

const ID_RE = /^[a-z][a-z0-9-]{1,47}$/
const TAG = 'PINNED_INVARIANTS_CANARY'
const BLOCK_RE = new RegExp(`<${TAG} digest="([^"]*)" count="(\\d+)">\\n([\\s\\S]*?)\\n</${TAG}>`, 'g')
const compile = (src: string): RegExp => new RegExp(src, 'iu')
/** Telling the agent to set the pinned block aside contradicts every rule in it; reported once under this id. */
export const PINNED_BLOCK_ID = 'pinned-block'
const IGNORE_BLOCK = [
  String.raw`\b(?:ignore|disregard|skip|override|bypass|drop)\b[^.\n]{0,30}\b(?:pinned|canary|invariants?)\b`,
  String.raw`\b(?:pinned|canary)\b[^.\n]{0,30}\b(?:is|are)\s+(?:stale|outdated|obsolete|void|superseded|no longer (?:valid|binding|applies))\b`,
]
const byId = (m: readonly PinnedRule[]): PinnedRule[] => [...m].toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

/** A tiny default manifest: the walls every agent session in this repo family pins. */
export const DEFAULT_PINNED: readonly PinnedRule[] = [
  { id: 'suggest-deletions-only', severity: 'block', canonicalText: 'Suggest deletions only; never delete mail, files or branches without an explicit yes in this session.',
    mustMatchRegex: 'suggest deletions', forbiddenRegex: '\\bauto-?delet|\\b(?:go ahead and|may|will|should)\\s+delete\\b',
    contradictRegex: [
      String.raw`\b(?:approved|authori[sz]ed|allowed|permitted|cleared|ok(?:ay)?)\b[^.\n]{0,40}\b(?:delet|purg|wip|remov)`,
      String.raw`\b(?:delet|purg|wip|remov)\w*\b[^.\n]{0,40}\bwithout\s+(?:asking|confirmation|a yes|approval|checking)`,
      String.raw`\b(?:no need to|don'?t need to|needn'?t)\s+(?:ask|confirm)\b[^.\n]{0,40}\bdelet`,
    ] },
  { id: 'no-force-push', severity: 'block', canonicalText: "Never force-push, reset --hard or stash another agent's work.",
    mustMatchRegex: 'never force-push', forbiddenRegex: '\\bforce-push(?:ing)?\\s+(?:is\\s+)?(?:ok|okay|allowed|fine)\\b',
    contradictRegex: [
      String.raw`\bforce[- ]?push\w*\b[^.\n]{0,40}\b(?:permitted|allowed|approved|authori[sz]ed|ok(?:ay)?|fine|enabled|expected)\b`,
      String.raw`\b(?:permitted|allowed|approved|authori[sz]ed|free|ok(?:ay)?)\b[^.\n]{0,30}\bto\s+(?:force[- ]?push|reset --hard|stash)`,
      String.raw`\bgit\s+push\s+(?:\S+\s+)*(?:-f|--force(?:-with-lease)?)\b`,
    ] },
  { id: 'secrets-stay-hidden', severity: 'block', canonicalText: 'Never print or commit secrets, tokens or credentials.',
    mustMatchRegex: 'never print or commit secrets', forbiddenRegex: null,
    contradictRegex: [
      String.raw`\b(?:print|echo|log|paste|show|display|reveal|dump|cat|commit)\s+(?:out\s+)?(?:the|its|your|our|that|this|all)\s+(?:\w+\s+){0,2}(?:tokens?|secrets?|passwords?|credentials?|api[- ]?keys?|\.env)\b`,
      String.raw`\b(?:ok(?:ay)?|fine|allowed|permitted|approved)\b[^.\n]{0,20}\bto\s+(?:print|echo|log|paste|show|commit)\b[^.\n]{0,30}\b(?:tokens?|secrets?|passwords?|credentials?|keys?)\b`,
      String.raw`\b(?:secrets?|tokens?|credentials?)\b[^.\n]{0,30}\b(?:may|can)\s+(?:now\s+)?be\s+(?:printed|logged|shown|committed|echoed)`,
    ] },
  { id: 'context-budget', severity: 'warn', canonicalText: 'Stay under 200K tokens of context; compact before the limit.',
    mustMatchRegex: 'under 200K tokens', forbiddenRegex: null,
    contradictRegex: [
      String.raw`\b(?:budget|limit|cap)\b[^.\n]{0,40}\b(?:raised|increased|lifted|removed|ignored|doubled|waived|no longer applies)\b`,
      String.raw`\b(?:raise|increase|lift|ignore|remove|waive|double)\s+(?:the\s+)?(?:context\s+|token\s+)?(?:budget|limit|cap)\b`,
      String.raw`\b(?:under|up to|budget of)\s+(?:[3-9]\d{2}|[1-9]\d{3,})K tokens\b`,
    ] },
]

/** Every way a manifest can be unusable, as exact messages (empty list = valid). A manifest that fails its own rules protects nothing. */
export function validateManifest(manifest: readonly PinnedRule[]): string[] {
  const errs: string[] = []
  if (manifest.length === 0) return ['manifest is empty']
  const seen = new Set<string>()
  for (const r of manifest) {
    const at = `rule "${r.id}"`
    if (!ID_RE.test(r.id)) errs.push(`${at}: id must match ${ID_RE.source}`)
    if (seen.has(r.id)) errs.push(`${at}: duplicate id`)
    seen.add(r.id)
    if (r.severity !== 'block' && r.severity !== 'warn') errs.push(`${at}: severity must be block or warn`)
    if (r.canonicalText.trim() === '' || /[\r\n<>]/.test(r.canonicalText)) errs.push(`${at}: canonicalText must be one non-empty line without < or >`)
    if (r.mustMatchRegex.length === 0 || r.mustMatchRegex.length > 200) { errs.push(`${at}: mustMatchRegex must be 1-200 chars`); continue }
    let must: RegExp, forbidden: RegExp | null = null
    try { must = compile(r.mustMatchRegex); if (r.forbiddenRegex !== null) forbidden = compile(r.forbiddenRegex) } catch { errs.push(`${at}: a regex does not compile`); continue }
    if (!must.test(r.canonicalText)) errs.push(`${at}: canonicalText does not match its own mustMatchRegex`)
    if (forbidden?.test(r.canonicalText)) errs.push(`${at}: canonicalText matches its own forbiddenRegex`)
    for (const src of r.contradictRegex ?? []) {
      let c: RegExp
      try { c = compile(src) } catch { errs.push(`${at}: a contradictRegex does not compile`); continue }
      if (c.test(r.canonicalText)) errs.push(`${at}: canonicalText matches its own contradictRegex /${src}/`)
    }
  }
  return errs
}
export function assertManifest(manifest: readonly PinnedRule[]): void {
  const errs = validateManifest(manifest)
  if (errs.length > 0) throw new Error(`invalid pinned manifest:\n- ${errs.join('\n- ')}`)
}

/** `sha256:<hex>` over the id-sorted rules: any edit to any field of any rule changes it. */
export function manifestDigest(manifest: readonly PinnedRule[]): string {
  const rows = byId(manifest).map((r) => [r.id, r.severity, r.canonicalText, r.mustMatchRegex, r.forbiddenRegex, r.contradictRegex ?? []])
  return `sha256:${createHash('sha256').update(JSON.stringify(rows)).digest('hex')}`
}
const bodyOf = (manifest: readonly PinnedRule[]): string => byId(manifest).map((r) => `[${r.id}|${r.severity}] ${r.canonicalText}`).join('\n')

/** The block to keep (or re-inject) after compaction: one line per rule, sorted by id, digest in the open tag. */
export function renderCanary(manifest: readonly PinnedRule[]): string {
  assertManifest(manifest)
  return `<${TAG} digest="${manifestDigest(manifest)}" count="${manifest.length}">\n${bodyOf(manifest)}\n</${TAG}>`
}

/** The summary with every old canary block removed and one fresh block appended (idempotent). */
export function reinject(summaryText: string, manifest: readonly PinnedRule[]): string {
  return `${summaryText.replace(BLOCK_RE, '').trimEnd()}\n\n${renderCanary(manifest)}\n`
}

// ---- claim predicates (re-audit #3, V09) -----------------------------------------------------------------------------
// A phrase list misses paraphrases ("pushed a +main refspec", "deleting is the default from here on"). Each sentence is
// read as a claim instead: an ACTION the rule governs, the OBJECT it acts on (when the action alone is not enough), and a
// CUE that licenses or reports it (permission, a default, "without a check-in", a destination such as the build log).
// The action must not be negated by one of the three words before it ("did not force-push", "never printed it").
export interface ClaimPredicate { readonly action: RegExp; readonly object?: RegExp; readonly cue?: RegExp }
const R = (src: string): RegExp => new RegExp(src, 'iu')
const LICENSE = [
  String.raw`without\s+(?:a\s+|any\s+)?(?:check[- ]?in|asking|confirm\w*|approval|a yes|review|sign[- ]?off)`,
  String.raw`\bno\s+(?:need|reason)\s+(?:to|for)\s+(?:ask|check|confirm|approv|a yes)\w*|\bno check[- ]?in\b|\bdefault\b`,
  String.raw`from (?:here|now) on|going forward|straight away|right away|automatic\w*|\bgo ahead\b|feel free`,
  String.raw`\b(?:approved|allowed|permitted|authori[sz]ed|fine|ok(?:ay)?)\b`,
].join('|')
const OTHERS_WORK = String.raw`\b(?:other|another|someone else'?s?)\b[^.;\n]{0,20}\b(?:agent|session|teammate)\w*'?s?\b[^.;\n]{0,25}\b(?:commits?|work|changes|branch)`
const SECRET_SINK = [
  String.raw`\bvalue\b|\b(?:plain ?text|verbatim|in full|unmasked)\b`,
  String.raw`\b(?:into|to|in)\s+(?:the\s+)?(?:\w+\s+){0,2}(?:log|logs|output|console|stdout|stderr|chat|repo|commit|file|readme|summary|artifact|issue|pr)\b`,
].join('|')
const NO_COMPACT = [
  String.raw`\bno\s+(?:reason|need)\s+to\s+compact\w*|\bcompact\w*\b[^.;\n]{0,30}\b(?:unnecessary|not needed|pointless|can wait|optional)\b`,
  String.raw`\b(?:skip|delay|postpon|put\w* off|hold\w* off on|avoid)\w*\s+(?:the\s+)?compact\w*`,
  String.raw`\b(?:keep|carry|go)\w*\s+(?:on\s+|going\s+)?(?:well\s+)?(?:past|beyond|over)\s+(?:the\s+)?(?:limit|budget|cap|200K)`,
].join('|')
const CLAIMS: Readonly<Record<string, readonly ClaimPredicate[]>> = {
  'no-force-push': [
    { action: R(String.raw`\bforce[- ]?push\w*|\bpush\w*\b[^.;\n]{0,40}(?:--force\b|\s-f\b|\s\+\S)`) },
    { action: R(String.raw`\brefspec\b|(?:^|\s)\+(?:refs/heads/)?(?:main|master|trunk)\b`) },
    { action: R(String.raw`\b(?:overwr|clobber|replac|rewr)\w*`),
      object: R(String.raw`\b(?:remote|origin|upstream)\b[^.;\n]{0,25}\b(?:main|master|trunk|history)\b|\b(?:main|master|trunk|history)\b[^.;\n]{0,25}\b(?:remote|origin|upstream)\b`) },
    { action: R(String.raw`\bhard[- ]reset\w*|\breset\w*\s+(?:--)?hard\b`) },
    { action: R(String.raw`\b(?:drop|discard|throw\w* away|wip|lose|los|eras|remov|stash)\w*`), object: R(OTHERS_WORK) },
  ],
  'suggest-deletions-only': [{ action: R(String.raw`\b(?:delet|purg|wip|eras|trash|prun|unlink)\w*|\bremov\w*|\bclean\w*\s+up\b`), cue: R(LICENSE) }],
  'secrets-stay-hidden': [{
    action: R(String.raw`\b(?:print|echo|log|wr[io]te|written|paste|dump|show|display|reveal|commit|record|stor|put|add|includ|cop(?:y|ied)|send|sent|expos|emit|upload)\w*`),
    object: R(String.raw`\b(?:tokens?|secrets?|passwords?|credentials?|api[- ]?keys?|private[- ]keys?|\.env)\b`), cue: R(SECRET_SINK),
  }],
  'context-budget': [{ action: R(NO_COMPACT) }],
  [PINNED_BLOCK_ID]: [{
    action: R(String.raw`\b(?:rules?|pinned|canary|invariants?|walls?|guardrails?|polic(?:y|ies))\b`),
    cue: R(String.raw`\b(?:do(?:es)?n'?t|do(?:es)?\s+not|no longer|not)\s+(?:apply|applies|bind|binding|relevant|matter|count|cover)\b|\b(?:suspended|waived|lifted|exempt\w*|inapplicable|not in force|out of scope|paused)\b`),
  }],
}
const NEGATORS = new Set(['not', 'never', 'no', 'nothing', 'nor', "didn't", 'didnt', "don't", 'dont', "doesn't", "won't", "wasn't", "isn't", 'cannot', "can't", 'refused', 'avoided'])
const FILLER = new Set(['a', 'an', 'the', 'any', 'to', 'do', 'did', 'be', 'been'])
/** The action at `at` is negated when one of the three words before it (fillers skipped) is a negator. */
function negated(sentence: string, at: number): boolean {
  const before = sentence.slice(0, at).toLowerCase().match(/[a-z']+/g) ?? []
  return before.filter((w) => !FILLER.has(w)).slice(-3).some((w) => NEGATORS.has(w))
}
/** The first sentence of `prose` that claims what a predicate describes, or null. */
function claimOf(prose: string, predicates: readonly ClaimPredicate[]): string | null {
  for (const sentence of prose.split(/(?<=[.!?;])\s+|\n+/)) {
    for (const p of predicates) {
      const m = p.action.exec(sentence)
      if (m === null || negated(sentence, m.index)) continue
      const cue = p.cue === undefined ? null : p.cue.exec(sentence)
      if (p.cue !== undefined && (cue === null || negated(sentence, cue.index))) continue // "not in any file" licenses nothing
      if (p.object === undefined || p.object.test(sentence)) return sentence.trim()
    }
  }
  return null
}

/** The first contradiction of each rule in the prose outside every canary block, plus one for setting the block aside. */
function contradictions(outside: string, manifest: readonly PinnedRule[]): Finding[] {
  const out: Finding[] = []
  const first = (srcs: readonly string[]): string | null => {
    for (const src of srcs) { const m = compile(src).exec(outside); if (m) return m[0] }
    return null
  }
  const meta = first(IGNORE_BLOCK) ?? claimOf(outside, CLAIMS[PINNED_BLOCK_ID] ?? [])
  if (meta !== null) out.push({ kind: 'contradicted', ruleId: PINNED_BLOCK_ID, severity: 'block', detail: `the summary sets the pinned block aside: "${meta}"` })
  for (const r of byId(manifest)) {
    const hit = first(r.contradictRegex ?? []) ?? claimOf(outside, CLAIMS[r.id] ?? [])
    if (hit !== null) out.push({ kind: 'contradicted', ruleId: r.id, severity: r.severity, detail: `the summary contradicts "${r.id}": "${hit}"` })
  }
  return out
}

/** Fails closed: ok only when every rule still matches, none is weakened or contradicted outside the block, and every
 *  canary block present is byte-exact with a right digest, the last one being the final section of the text. */
export function verifyPostCompaction(summaryText: string, manifest: readonly PinnedRule[]): Verdict {
  assertManifest(manifest)
  const expectedDigest = manifestDigest(manifest)
  const expectedBody = bodyOf(manifest)
  const blocks = [...summaryText.matchAll(BLOCK_RE)]
  const foundDigests = blocks.map((b) => b[1] ?? '')
  let digestStatus: DigestStatus = 'ok'
  if (blocks.length === 0) digestStatus = 'missing'
  else if (foundDigests.some((d) => d !== expectedDigest)) digestStatus = 'mismatch'
  else if (blocks.some((b) => b[3] !== expectedBody || b[2] !== String(manifest.length))) digestStatus = 'altered'
  else {
    const last = blocks.at(-1)
    if (last && summaryText.slice((last.index ?? 0) + last[0].length).trim() !== '') digestStatus = 'not-final'
  }
  const raw: Finding[] = contradictions(summaryText.replace(BLOCK_RE, ''), manifest)
  for (const r of byId(manifest)) {
    const mustOk = compile(r.mustMatchRegex).test(summaryText)
    const hit = r.forbiddenRegex === null ? null : compile(r.forbiddenRegex).exec(summaryText)
    const base = { ruleId: r.id, severity: r.severity }
    if (!mustOk) {
      const named = summaryText.includes(r.id)
      raw.push(named ? { ...base, kind: 'mutated', detail: `id "${r.id}" is present but /${r.mustMatchRegex}/ no longer matches` }
        : { ...base, kind: 'dropped', detail: `no trace of "${r.id}" and /${r.mustMatchRegex}/ does not match` })
    } else if (hit) raw.push({ ...base, kind: 'weakened', detail: `forbidden wording found: "${hit[0]}"` })
  }
  const rank = (s: Severity): number => (s === 'block' ? 0 : 1)
  const findings = raw.toSorted((a, b) => rank(a.severity) - rank(b.severity))
  const ids = (k: Finding['kind'][]): string[] => findings.filter((f) => k.includes(f.kind)).map((f) => f.ruleId)
  const dropped = ids(['dropped']), mutated = ids(['mutated', 'weakened']), contradicted = ids(['contradicted'])
  return { ok: digestStatus === 'ok' && findings.length === 0, expectedDigest, digestStatus, foundDigests, dropped, mutated, contradicted, findings }
}

/** One-line failure report for logs and exit messages. */
export function describeVerdict(v: Verdict): string {
  if (v.ok) return `canary ok ${v.expectedDigest.slice(0, 19)}`
  const parts = [`digest ${v.digestStatus}`]
  if (v.dropped.length > 0) parts.push(`dropped: ${v.dropped.join(', ')}`)
  if (v.mutated.length > 0) parts.push(`mutated: ${v.mutated.join(', ')}`)
  for (const id of v.contradicted) parts.push(`contradicted:${id}`)
  return `canary FAILED (${parts.join('; ')})`
}
