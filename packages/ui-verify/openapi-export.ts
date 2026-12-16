// openapi-export: Acme's contract is a map keyed "METHOD /path" (packages/contract/routes.ts RULES) with no OpenAPI document, so
// Schemathesis had nothing to read (BENCH-3). This turns typed route definitions into a valid OpenAPI 3.1 JSON, deterministically
// (sorted keys, stable operationIds), and validates the result itself, so CI can feed it straight to Schemathesis:
//   schemathesis run openapi.json --url <DEV or loopback>        (command built by `schemathesisCommand`, same wall as dev-fuzz-guard)
// Rules applied to every route (Acme rule 2): a write carries a required Idempotency-Key header; money is integer minor units.
import { assertDrillOrigin } from './dev-fuzz-guard.ts'

export type Schema =
  | { type: 'string'; minLength?: number; maxLength?: number; format?: string; pattern?: string; enum?: string[] }
  | { type: 'integer'; minimum?: number; maximum?: number; 'x-minor-units'?: true }
  | { type: 'number' | 'boolean' | 'null' }
  | { type: 'array'; items: Schema; maxItems?: number }
  | { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false }
  | { $ref: string }
  | { oneOf: Schema[] }
export const s = {
  string: (o: { minLength?: number; maxLength?: number; format?: string; pattern?: string } = {}): Schema => ({ type: 'string', ...o }),
  enum: (...v: string[]): Schema => ({ type: 'string', enum: v }),
  int: (o: { minimum?: number; maximum?: number } = {}): Schema => ({ type: 'integer', ...o }),
  /** Integer minor units (cents, never a float). */
  cents: (): Schema => ({ type: 'integer', minimum: 0, 'x-minor-units': true }),
  bool: (): Schema => ({ type: 'boolean' }),
  array: (items: Schema, o: { maxItems?: number } = {}): Schema => ({ type: 'array', items, ...o }),
  object: (props: Record<string, Schema>, o: { optional?: string[] } = {}): Schema => ({ type: 'object', properties: props, required: Object.keys(props).filter((k) => !(o.optional ?? []).includes(k)).toSorted(), additionalProperties: false }),
  nullable: (x: Schema): Schema => ({ oneOf: [x, { type: 'null' }] }),
  ref: (name: string): Schema => ({ $ref: `#/components/schemas/${name}` }),
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export interface RouteDef {
  summary: string
  operationId?: string
  capability?: string                     // the capability the route requires (becomes x-capability); omit + public:true for open routes
  public?: boolean
  params?: Record<string, Schema>         // path params; any `{x}` not listed here is a plain string
  query?: Record<string, Schema>
  optionalQuery?: string[]
  body?: Schema
  noIdempotencyKey?: boolean              // opt out for inbound webhooks
  responses: Record<number, { description: string; schema?: Schema }>
}
export type Routes = Record<`${Method} /${string}`, RouteDef>
export interface ExportInput { title: string; version: string; servers?: string[]; routes: Routes; schemas?: Record<string, Schema> }

const WRITES = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE'])
const toTemplate = (p: string): string => p.replace(/:([A-Za-z_]\w*)/g, '{$1}')
const camel = (m: string, p: string): string => m.toLowerCase() + toTemplate(p).replace(/\{(\w+)\}/g, 'By-$1').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
const sortKeys = <T,>(v: T): T => (Array.isArray(v) ? (v.map(sortKeys) as T) : v && typeof v === 'object' ? (Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) as T) : v)

export function exportOpenApi(input: ExportInput): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const [key, r] of Object.entries<RouteDef>(input.routes)) {
    const [method, raw] = key.split(' ') as [Method, string]
    const path = toTemplate(raw)
    const parameters: unknown[] = []
    for (const name of [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '')) parameters.push({ name, in: 'path', required: true, schema: r.params?.[name] ?? s.string() })
    for (const [name, schema] of Object.entries(r.query ?? {})) parameters.push({ name, in: 'query', required: !(r.optionalQuery ?? []).includes(name), schema })
    if (WRITES.has(method) && !r.noIdempotencyKey) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: s.string({ minLength: 8, maxLength: 128 }) })
    const op: Record<string, unknown> = { operationId: r.operationId ?? camel(method, raw), summary: r.summary, parameters, responses: {} }
    if (r.body) op['requestBody'] = { required: true, content: { 'application/json': { schema: r.body } } }
    const responses = op['responses'] as Record<string, unknown>
    for (const [code, x] of Object.entries(r.responses)) responses[code] = { description: x.description, ...(x.schema ? { content: { 'application/json': { schema: x.schema } } } : {}) }
    responses['default'] = { description: 'Error', content: { 'application/json': { schema: s.ref('Problem') } } }
    if (r.noIdempotencyKey) op['x-no-idempotency'] = true
    if (r.public) op['security'] = []
    else { op['security'] = [{ bearer: [] }]; if (r.capability) op['x-capability'] = r.capability }
    ;(paths[path] ??= {})[method.toLowerCase()] = op
  }
  const doc = {
    openapi: '3.1.0',
    info: { title: input.title, version: input.version },
    ...(input.servers ? { servers: input.servers.map((url) => ({ url })) } : {}),
    paths,
    components: {
      schemas: { Problem: s.object({ code: s.string(), message: s.string() }), ...input.schemas },
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    },
  }
  return sortKeys(doc)
}

/** Structural check of what Schemathesis will trip on. Returns problems, empty when valid. */
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export function validateOpenApi(doc: Record<string, unknown>): string[] {
  const errs: string[] = []
  if (!/^3\.1\.\d+$/.test(String(doc['openapi']))) errs.push(`openapi: expected 3.1.x, got ${String(doc['openapi'])}`)
  if (!obj(doc['info'])['title'] || !obj(doc['info'])['version']) errs.push('info: title and version are required')
  const ids = new Map<string, string>()
  const refs: string[] = []
  const collect = (v: unknown): void => { if (Array.isArray(v)) { for (const x of v) collect(x) } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === '$ref' && typeof x === 'string') refs.push(x); else collect(x) } }
  for (const [path, item] of Object.entries(obj(doc['paths']))) {
    if (!path.startsWith('/')) errs.push(`${path}: a path starts with /`)
    const templ = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '')
    for (const [method, rawOp] of Object.entries(obj(item))) {
      const op = obj(rawOp)
      const at = `${method.toUpperCase()} ${path}`
      const opId = String(op['operationId'])
      if (!op['operationId']) errs.push(`${at}: operationId is missing`)
      else if (ids.has(opId)) errs.push(`${at}: operationId "${opId}" duplicates ${ids.get(opId)}`)
      else ids.set(opId, at)
      const params = (Array.isArray(op['parameters']) ? (op['parameters'] as unknown[]) : []).map(obj)
      const declared = params.filter((p) => p['in'] === 'path')
      for (const t of templ) if (!declared.some((p) => p['name'] === t)) errs.push(`${at}: path parameter {${t}} is not declared`)
      for (const p of declared) { if (!templ.includes(String(p['name']))) errs.push(`${at}: declared path parameter "${String(p['name'])}" is not in the path`); if (p['required'] !== true) errs.push(`${at}: path parameter "${String(p['name'])}" must be required`) }
      if (WRITES.has(method.toUpperCase()) && !op['x-no-idempotency'] && !params.some((p) => p['in'] === 'header' && p['name'] === 'Idempotency-Key' && p['required'] === true)) errs.push(`${at}: a write needs a required Idempotency-Key header`)
      if (method === 'get' && op['requestBody']) errs.push(`${at}: GET cannot have a request body`)
      if (!op['responses'] || Object.keys(obj(op['responses'])).length === 0) errs.push(`${at}: at least one response`)
    }
  }
  collect(doc)
  for (const r of refs) { const m = /^#\/components\/schemas\/(\w+)$/.exec(r); if (!m || !obj(obj(doc['components'])['schemas'])[m[1] ?? '']) errs.push(`$ref ${r} does not resolve`) }
  const money = (v: unknown, at: string): void => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/(cents|amount|minor)/i.test(k) && x && typeof x === 'object' && (x as { type?: string }).type === 'number') errs.push(`${at}.${k}: money is integer minor units, never number`); money(x, `${at}.${k}`) } }
  money(doc['paths'], 'paths'); money(doc['components'], 'components')
  return errs
}

export const schemathesisCommand = (specPath: string, baseUrl: string): string[] => { assertDrillOrigin(baseUrl); return ['schemathesis', 'run', specPath, '--url', baseUrl] }
