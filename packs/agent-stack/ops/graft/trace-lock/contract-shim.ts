// Minimal zero-dep type guard shim vendored alongside grafted module.

import { createHash } from 'node:crypto';
export { isRecord, parseJson } from '../../../src/parse-json.ts';
export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

// secret-patterns: the one table of credential shapes, shared by the open-source readiness gate (bin/upstream-oss-check.ts)
// and every config generator's validator (a generated Caddyfile or unit must never carry one). A finding never echoes
// the secret: `redact` keeps a short prefix and the length, enough to find the line, useless to an attacker.
export interface SecretRule { readonly id: string; readonly re: RegExp; readonly what: string }

const SECRET_RULES: readonly SecretRule[] = [
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/, what: 'a private key block' },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/, what: 'a GitHub token' },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, what: 'an AWS access key id' },
  { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/, what: 'a Slack token' },
  { id: 'stripe-live-key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/, what: 'a live Stripe key' },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/, what: 'a Google API key' },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/, what: 'an npm token' },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/, what: 'an Anthropic API key' },
  { id: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{20,}T3BlbkFJ[A-Za-z0-9]{20,}/, what: 'an OpenAI API key' },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, what: 'a JSON Web Token' },
  { id: 'cloudflare-api-token', re: /\b(?:CLOUDFLARE|CF)_API_(?:TOKEN|KEY)\s*[=:]\s*["']?[A-Za-z0-9_-]{37,}/, what: 'a Cloudflare API token' },
]

/** Bits per character: a real secret is random; `placeholder-value-here` is not. */
function entropy(s: string): number {
  const n = new Map<string, number>()
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1)
  let h = 0
  for (const k of n.values()) { const p = k / s.length; h -= p * Math.log2(p) }
  return h
}

const ASSIGNED = /\b(?:api[_-]?key|secret|token|passw(?:or)?d|client[_-]?secret|access[_-]?key|private[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{20,})["']/gi
const PLACEHOLDER = /^(?:\$\{|\$[A-Z_]|<|%|\{\{)|(?:x{6,}|changeme|example|placeholder|redacted|dummy|your[_-]|not[_-]a[_-]secret)/i
const SECRET_GLOBAL = SECRET_RULES.map((r) => ({
  id: r.id, what: r.what, g: new RegExp(r.re.source, r.re.flags.includes('g') ? r.re.flags : `${r.re.flags}g`),
}))
const KEY_HINT = '\\b(?:api[_-]?key|secret|token|passw(?:or)?d|client[_-]?secret|access[_-]?key|private[_-]?key)\\b'
const SECRET_CANDIDATE = new RegExp(`(?:${SECRET_RULES.map((r) => r.re.source).join('|')}|${KEY_HINT})`, 'i')

export interface SecretHit { readonly id: string; readonly what: string; readonly match: string; readonly index: number }

/** Every credential-shaped string in `text` (fixed shapes, then high-entropy literals assigned to a secret-named key). */
export function findSecrets(text: string): SecretHit[] {
  if (!SECRET_CANDIDATE.test(text)) return []
  const out: SecretHit[] = []
  for (const r of SECRET_GLOBAL) {
    for (const m of text.matchAll(r.g)) out.push({ id: r.id, what: r.what, match: m[0], index: m.index })
  }
  for (const m of text.matchAll(ASSIGNED)) {
    const v = m[1] ?? ''
    if (PLACEHOLDER.test(v) || entropy(v) < 3.5 || !/[0-9]/.test(v) || !/[A-Za-z]/.test(v)) continue
    if (out.some((o) => o.match.includes(v))) continue
    out.push({ id: 'assigned-secret', what: 'a high-entropy literal assigned to a secret-named key', match: v, index: m.index + m[0].indexOf(v) })
  }
  return out.toSorted((a, b) => a.index - b.index)
}

/** `ghp_…(40 chars)`: never the value itself. */
export const redact = (s: string): string => `${s.slice(0, Math.min(4, Math.floor(s.length / 4)))}…(${s.length} chars)`
