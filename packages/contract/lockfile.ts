// Contract lockfile: a route+schema manifest compiled to a sorted, canonical contract.lock.json with a SHA-256
// fingerprint, and a classifier for the change between two locks. Pure: the caller reads and writes the files.
//   BREAKING  a removed route, a changed success status, a removed or newly optional response key, a narrowed or
//             changed response type, a newly required request key, a narrowed request type, a key a strict
//             object (additionalProperties false, or a strict-pinned route) did not allow
//   ADDITIVE  a new route, a new optional request key, a widened request type, a new response key
//   SAFE      nothing a client can observe changed (descriptions, key order)
import { createHash } from 'node:crypto'
import { isRecord } from './strict-json.ts'

export interface Schema {
  readonly type: readonly string[]; readonly enum?: readonly (string | number | boolean | null)[]
  readonly properties?: Readonly<Record<string, Schema>>; readonly required?: readonly string[]
  readonly strict?: boolean; readonly items?: Schema
}
export interface LockRoute {
  readonly id: string; readonly status: number; readonly strict: boolean
  readonly request: Schema | null; readonly response: Schema
}
export interface ContractLock {
  readonly schema: 'siso.contract-lock/1'; readonly sha256: string; readonly routes: readonly LockRoute[]
}
export type ChangeClass = 'BREAKING' | 'ADDITIVE' | 'SAFE'
export interface Change {
  readonly route: string; readonly path: string; readonly kind: string; readonly class: ChangeClass
}
export interface LockDiff { readonly class: ChangeClass; readonly changes: readonly Change[] }

const TYPES = new Set(['string', 'integer', 'number', 'boolean', 'null', 'object', 'array'])

/** A manifest schema node to its canonical form; descriptions and unknown keys are dropped. */
export function parseSchema(v: unknown, at: string): Schema {
  if (!isRecord(v)) throw new Error(`${at}: a schema is an object`)
  const raw = v['type']
  const type = (Array.isArray(raw) ? raw : [raw]).map(String).toSorted()
  if (type.length === 0 || type.some((t) => !TYPES.has(t))) {
    throw new Error(`${at}: type must be one of ${[...TYPES].join('|')}`)
  }
  const out: { -readonly [K in keyof Schema]: Schema[K] } = { type }
  if (Array.isArray(v['enum'])) {
    const json = (e: unknown): string => JSON.stringify(e)
    out.enum = v['enum'].map((e) => (typeof e === 'object' ? json(e) : e))
      .toSorted((a, b) => (json(a) < json(b) ? -1 : json(a) > json(b) ? 1 : 0))
  }
  if (isRecord(v['properties'])) {
    const props: Record<string, Schema> = {}
    for (const k of Object.keys(v['properties']).toSorted()) props[k] = parseSchema(v['properties'][k], `${at}/${k}`)
    out.properties = props
    out.required = (Array.isArray(v['required']) ? v['required'].map(String) : []).toSorted()
    out.strict = v['additionalProperties'] === false
  }
  if (v['items'] !== undefined) out.items = parseSchema(v['items'], `${at}/items`)
  return out
}

const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isRecord(x)
  ? Object.fromEntries(Object.keys(x).toSorted().map((k) => [k, x[k]])) : x))

/** Compile a manifest { routes: [{ method, path, status, request?, response, strict? }] } into a sorted lock. */
export function compileLock(manifest: unknown): ContractLock {
  const list = isRecord(manifest) ? manifest['routes'] : undefined
  if (!Array.isArray(list)) throw new Error('manifest: needs { "routes": [ ... ] }')
  const routes = list.map((r: unknown, i): LockRoute => {
    if (!isRecord(r) || typeof r['method'] !== 'string' || typeof r['path'] !== 'string') {
      throw new Error(`route ${i}: needs "method" and "path"`)
    }
    const id = `${r['method'].toUpperCase()} ${r['path']}`
    const status = r['status'] ?? 200
    if (typeof status !== 'number' || !Number.isInteger(status)) throw new Error(`${id}: status must be an integer`)
    const request = r['request'] === undefined ? null : parseSchema(r['request'], `${id} request`)
    return { id, status, strict: r['strict'] === true, request, response: parseSchema(r['response'], `${id} response`) }
  }).toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const dup = routes.find((r, i) => routes[i - 1]?.id === r.id)
  if (dup) throw new Error(`${dup.id}: listed twice`)
  const sha256 = createHash('sha256').update(canonical(routes)).digest('hex')
  return { schema: 'siso.contract-lock/1', sha256, routes }
}

/** The lock's file text: canonical JSON, one trailing newline, so a rebuild is byte-identical. */
export const renderLock = (lock: ContractLock): string => `${JSON.stringify(JSON.parse(canonical(lock)), null, 1)}\n`

const subset = <T>(a: readonly T[], b: readonly T[]): boolean => a.every((x) => b.includes(x))
const same = <T>(a: readonly T[], b: readonly T[]): boolean => subset(a, b) && subset(b, a)

/** Values a schema admits, as type names plus an enum: a narrowing removes some, a widening adds some. */
function compareAdmits(was: Schema, now: Schema): 'same' | 'narrowed' | 'widened' | 'changed' {
  const t = same(was.type, now.type) ? 'same' : subset(now.type, was.type) ? 'narrowed'
    : subset(was.type, now.type) ? 'widened' : 'changed'
  const we = was.enum, ne = now.enum
  const e = we === ne || (we && ne && same(we, ne)) ? 'same' : !ne ? 'widened' : !we ? 'narrowed'
    : subset(ne, we) ? 'narrowed' : subset(we, ne) ? 'widened' : 'changed'
  if (t === 'same') return e
  return e === 'same' || e === t ? t : 'changed'
}

type Side = 'request' | 'response'
function walk(route: string, side: Side, was: Schema, now: Schema, path: string, pinned: boolean, out: Change[]): void {
  const add = (kind: string, cls: ChangeClass, at = path): void => { out.push({ route, path: at, kind, class: cls }) }
  const admits = compareAdmits(was, now)
  if (admits !== 'same') {
    const breaks = side === 'response' || admits === 'narrowed' || admits === 'changed'
    add(`${side}-type-${admits}`, breaks ? 'BREAKING' : 'ADDITIVE')
  }
  if (was.items && now.items) walk(route, side, was.items, now.items, `${path}/items`, pinned, out)
  const wp = was.properties ?? {}, np = now.properties ?? {}
  const wr = was.required ?? [], nr = now.required ?? []
  const strictNow = now.strict === true || (side === 'response' && pinned)
  if (side === 'request' && now.strict === true && was.strict !== true) add('request-strict-extra-key', 'BREAKING')
  for (const k of [...new Set([...Object.keys(wp), ...Object.keys(np)])].toSorted()) {
    const at = `${path}/${k}`, w = wp[k], n = np[k]
    if (w && n) {
      walk(route, side, w, n, at, pinned, out)
      if (side === 'request' && nr.includes(k) && !wr.includes(k)) add('request-key-required', 'BREAKING', at)
      if (side === 'response' && wr.includes(k) && !nr.includes(k)) add('response-key-optional', 'BREAKING', at)
    } else if (w) {
      if (side === 'response') add('response-key-removed', 'BREAKING', at)
      else add('request-key-removed', strictNow ? 'BREAKING' : 'SAFE', at)
    } else if (side === 'request' && nr.includes(k)) add('request-key-required', 'BREAKING', at)
    else if (side === 'request') add('request-key-added', 'ADDITIVE', at)
    else add(strictNow ? 'response-strict-extra-key' : 'response-key-added', strictNow ? 'BREAKING' : 'ADDITIVE', at)
  }
}

const EMPTY: Schema = { type: ['object'], properties: {}, required: [] }
const rank: Readonly<Record<ChangeClass, number>> = { SAFE: 0, ADDITIVE: 1, BREAKING: 2 }

/** Every observable change from `was` to `now`, each classed; the diff's class is the worst of them. */
export function diffLocks(was: ContractLock, now: ContractLock): LockDiff {
  const changes: Change[] = []
  const before = new Map(was.routes.map((r) => [r.id, r]))
  const after = new Map(now.routes.map((r) => [r.id, r]))
  for (const [id, w] of before) {
    const n = after.get(id)
    if (!n) { changes.push({ route: id, path: '', kind: 'route-removed', class: 'BREAKING' }); continue }
    if (w.status !== n.status) changes.push({ route: id, path: '#status', kind: 'status-changed', class: 'BREAKING' })
    walk(id, 'request', w.request ?? EMPTY, n.request ?? EMPTY, '$request', false, changes)
    walk(id, 'response', w.response, n.response, '$response', n.strict, changes)
  }
  for (const id of after.keys()) {
    if (!before.has(id)) changes.push({ route: id, path: '', kind: 'route-added', class: 'ADDITIVE' })
  }
  const cls = changes.reduce<ChangeClass>((m, c) => (rank[c.class] > rank[m] ? c.class : m), 'SAFE')
  return { class: cls, changes }
}

/** A lock file's parsed JSON back to a lock: the fingerprint is recomputed and must match. */
export function readLock(doc: unknown): ContractLock {
  if (!isRecord(doc) || doc['schema'] !== 'siso.contract-lock/1' || !Array.isArray(doc['routes'])) {
    throw new Error('lock: not a siso.contract-lock/1 document')
  }
  const lock = compileLock({ routes: doc['routes'].map((r: unknown) => (isRecord(r) ? lockedRoute(r) : r)) })
  if (lock.sha256 !== doc['sha256']) {
    throw new Error(`lock: sha256 ${String(doc['sha256'])} does not match its routes (${lock.sha256})`)
  }
  return lock
}

function lockedRoute(r: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const [method = '', ...rest] = String(r['id']).split(' ')
  const back = (s: unknown): unknown => (isRecord(s) ? {
    type: s['type'], enum: s['enum'], required: s['required'],
    items: s['items'] === undefined ? undefined : back(s['items']),
    additionalProperties: s['strict'] === true ? false : undefined,
    properties: isRecord(s['properties'])
      ? Object.fromEntries(Object.entries(s['properties']).map(([k, v]) => [k, back(v)])) : undefined,
  } : s)
  return { method, path: rest.join(' '), status: r['status'], strict: r['strict'],
    request: r['request'] === null ? undefined : back(r['request']), response: back(r['response']) }
}
