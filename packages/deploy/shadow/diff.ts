// shadow diff: a 3-way wire comparator for shadow cutovers. Each exchange of a trace is answered twice by the
// baseline (A, B) and once by the candidate (C). Where A and B already disagree the path is volatile noise
// (timestamps, request ids, nonces, durations) and is masked for that route; everything else must match exactly.
// Sacred fields are never masked, however volatile: the HTTP status, integer minor-unit money (a key ending in
// cents, minor, amount, total, balance, fee, payout, gross or net), boolean authorization or capability flags and
// error codes. Opaque ids (UUID, ULID, prefixed ids) are compared up to renaming: across the whole trace the A id and
// the C id must form one strict 1-to-1 map (alpha-equivalence), so regenerated ids pass and a swapped, leaked or
// collapsed id fails. Pure: no clock, no I/O.

export interface WireResponse { readonly status: number; readonly body: unknown }
export interface Exchange {
  readonly route: string; readonly a: WireResponse; readonly b: WireResponse; readonly c: WireResponse
}
export type DiffKind = 'status' | 'sacred' | 'value' | 'missing' | 'extra' | 'alpha' | 'empty'
export interface DiffFinding {
  readonly step: number; readonly route: string; readonly path: string; readonly kind: DiffKind
  readonly a: string; readonly c: string; readonly detail: string
}
export interface ShadowReport {
  readonly ok: boolean; readonly findings: readonly DiffFinding[]
  readonly masked: readonly string[]; readonly idPairs: number
}

export const MONEY_KEY = /(cents|minor|amount|total|balance|fee|payout|gross|net)$/i
const AUTH_KEY = /(auth|allow|permi|capab|grant|access|scope|admin|owner|^can[A-Z_]|^is[A-Z_]|^has[A-Z_])/i
const ERROR_KEY = /^(code|errno|error|errors?_?code|reason_?code|errorcode)$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/
const PREFIXED = /^[a-z]{2,8}_[A-Za-z0-9]{10,}$/

/** True when a leaf is an opaque id: compared up to a consistent renaming, never byte for byte. */
export const isOpaqueId = (v: unknown): v is string =>
  typeof v === 'string' && (UUID.test(v) || ULID.test(v) || PREFIXED.test(v))

/** A sacred leaf is never masked: money, an authorization flag or an error code. */
export function isSacred(key: string, value: unknown): boolean {
  if (MONEY_KEY.test(key) && (typeof value === 'number' || typeof value === 'string')) return true
  if (typeof value === 'boolean' && AUTH_KEY.test(key)) return true
  return ERROR_KEY.test(key) && value !== null && typeof value !== 'object'
}

const esc = (k: string): string => k.replaceAll('~', '~0').replaceAll('/', '~1')

/** JSON-pointer leaves of a body; an empty object or array is a leaf of its own so a vanished container shows. */
export function flatten(body: unknown, at = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (Array.isArray(body)) {
    if (body.length === 0) out.set(at, [])
    for (const [i, v] of body.entries()) flatten(v, `${at}/${i}`, out)
  } else if (typeof body === 'object' && body !== null) {
    const entries = Object.entries(body)
    if (entries.length === 0) out.set(at, {})
    for (const [k, v] of entries) flatten(v, `${at}/${esc(k)}`, out)
  } else out.set(at, body)
  return out
}

/** The path with array indices folded, so noise learned on one item masks the same field on every item. */
export const shapeOf = (path: string): string => path.replace(/\/\d+(?=\/|$)/g, '/*')
const keyOf = (path: string): string => (path.split('/').at(-1) ?? '').replaceAll('~1', '/').replaceAll('~0', '~')
const show = (v: unknown): string => (v === undefined ? '(absent)' : JSON.stringify(v) ?? typeof v)

/** Volatile route+shape paths: where A and B disagree (or one lacks the path) and the leaf is not sacred. */
export function learnNoise(trace: readonly Exchange[]): Set<string> {
  const noise = new Set<string>()
  for (const x of trace) {
    const fa = flatten(x.a.body), fb = flatten(x.b.body)
    for (const p of new Set([...fa.keys(), ...fb.keys()])) {
      const va = fa.get(p), vb = fb.get(p)
      if (Object.is(va, vb) || (isOpaqueId(va) && isOpaqueId(vb))) continue
      if (isSacred(keyOf(p), va) || isSacred(keyOf(p), vb)) continue
      noise.add(`${x.route} ${shapeOf(p)}`)
    }
  }
  return noise
}

/** Bind the A id to the C id; a second partner on either side breaks the bijection. */
function bind(fwd: Map<string, string>, back: Map<string, string>, a: string, c: string): string | null {
  const hasC = fwd.get(a), hasA = back.get(c)
  if (hasC !== undefined && hasC !== c) return `${a} already maps to ${hasC}, now ${c} (a swapped or leaked id)`
  if (hasA !== undefined && hasA !== a) return `${c} already stands for ${hasA}, now ${a} (two ids collapsed into one)`
  fwd.set(a, c)
  back.set(c, a)
  return null
}

/** Compare the candidate with the baseline over a whole trace: status, sacred leaves, values, shape and ids. */
export function shadowDiff(trace: readonly Exchange[]): ShadowReport {
  if (trace.length === 0) {
    const detail = 'the trace has no exchanges: nothing was compared, and a vacuous green is red'
    return { ok: false, findings: [{ step: 0, route: '', path: '#trace', kind: 'empty', a: '', c: '', detail }], masked: [], idPairs: 0 }
  }
  const noise = learnNoise(trace)
  const findings: DiffFinding[] = []
  const fwd = new Map<string, string>(), back = new Map<string, string>()
  for (const [step, x] of trace.entries()) {
    const add = (path: string, kind: DiffKind, a: unknown, c: unknown, detail: string): void => {
      findings.push({ step, route: x.route, path, kind, a: show(a), c: show(c), detail })
    }
    if (x.a.status !== x.c.status || x.a.status !== x.b.status) {
      add('#status', 'status', x.a.status, x.c.status, 'the HTTP status is sacred: it is never masked')
    }
    const fa = flatten(x.a.body), fc = flatten(x.c.body)
    for (const p of new Set([...fa.keys(), ...fc.keys()])) {
      const va = fa.get(p), vc = fc.get(p)
      const sacred = isSacred(keyOf(p), va) || isSacred(keyOf(p), vc)
      if (isOpaqueId(va) && isOpaqueId(vc) && !sacred) {
        const broken = bind(fwd, back, va, vc)
        if (broken !== null) add(p, 'alpha', va, vc, broken)
        continue
      }
      if (Object.is(va, vc)) continue
      if (sacred) add(p, 'sacred', va, vc, 'money, authorization and error codes are never masked')
      else if (noise.has(`${x.route} ${shapeOf(p)}`)) continue
      else if (vc === undefined) add(p, 'missing', va, vc, 'the candidate dropped a field the baseline sends')
      else if (va === undefined) add(p, 'extra', va, vc, 'the candidate sends a field the baseline never did')
      else add(p, 'value', va, vc, 'A and B agree here, so the field is stable and C must match')
    }
  }
  return { ok: findings.length === 0, findings, masked: [...noise].toSorted(), idPairs: fwd.size }
}
