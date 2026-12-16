import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isRecord } from '../contract/contract.api.ts'
import { must } from '../../test-support/support.ts'
import { exportOpenApi, s, schemathesisCommand, validateOpenApi, type Routes } from './openapi-export.ts'

const ROUTES: Routes = {
  'GET /v2/board': { summary: 'Operator board', capability: 'board.read', responses: { 200: { description: 'board', schema: s.object({ rooms: s.array(s.ref('Room')) }) } } },
  'GET /v2/creators/:id': { summary: 'One creator', capability: 'creators.read', params: { id: s.string({ format: 'uuid' }) }, query: { fields: s.string() }, optionalQuery: ['fields'], responses: { 200: { description: 'creator', schema: s.ref('Creator') }, 404: { description: 'not found' } } },
  'POST /v2/payouts': { summary: 'Create a payout', capability: 'payouts.create', body: s.object({ creatorId: s.string({ format: 'uuid' }), cents: s.cents(), note: s.nullable(s.string()) }, { optional: ['note'] }), responses: { 201: { description: 'created', schema: s.ref('Payout') } } },
  'POST /v2/webhooks/site': { summary: 'Inbound site webhook', public: true, noIdempotencyKey: true, body: s.object({ event: s.enum('tip', 'join') }), responses: { 204: { description: 'ok' } } },
  'DELETE /v2/creators/:id': { summary: 'Archive a creator', capability: 'creators.archive', responses: { 204: { description: 'archived' } } },
}
const SCHEMAS = { Room: s.object({ id: s.string(), mode: s.enum('live', 'private', 'off') }), Creator: s.object({ id: s.string(), name: s.string() }), Payout: s.object({ id: s.string(), cents: s.cents() }) }
const doc = () => exportOpenApi({ title: 'Acme v2', version: '2026.12.9', servers: ['http://localhost:8787'], routes: ROUTES, schemas: SCHEMAS })

type Param = { name: string; in: string; required: boolean; schema: { type?: string; format?: string; minLength?: number; maxLength?: number } }
type Body = { required: string[]; properties: { cents: unknown; note: { oneOf: unknown[] } } }
type Op = {
  operationId: string; parameters: Param[]; security: unknown[]; requestBody?: unknown
  responses: Record<string, { content: { 'application/json': { schema: { $ref: string } } } }>
  'x-capability': string
}
type PostOp = Op & { requestBody: { content: { 'application/json': { schema: Body } } } }
type Item = { get: Op; post: PostOp; delete: Op }
type Doc = {
  openapi: string
  paths: { '/v2/board': Item; '/v2/creators/{id}': Item; '/v2/payouts': Item; '/v2/webhooks/site': Item }
  components: { schemas: { Creator?: unknown; Payout: { properties: { cents: unknown } } } }
}
/** The exported document, checked to the shape these tests read (no cast stands in for the check). */
function assertDoc(v: unknown): asserts v is Doc {
  assert.ok(isRecord(v) && typeof v['openapi'] === 'string' && isRecord(v['paths']) && isRecord(v['components']), 'doc() is an OpenAPI document with paths and components')
}
const docTyped = (): Doc => {
  const v: unknown = doc()
  assertDoc(v)
  return v
}

test('export is a valid OpenAPI 3.1 document, deterministic and JSON-clean', () => {
  const d = docTyped()
  assert.equal(d['openapi'], '3.1.0')
  assert.deepEqual(validateOpenApi(d), [])
  assert.deepEqual(Object.keys(d['paths']), ['/v2/board', '/v2/creators/{id}', '/v2/payouts', '/v2/webhooks/site'])
  assert.equal(JSON.stringify(doc()), JSON.stringify(doc()))
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d)
})

test('operations: ids, path params, capability, security, idempotency, nullable (3.1 oneOf null), integer minor units', () => {
  const d = docTyped()
  const get = d.paths['/v2/creators/{id}'].get, post = d.paths['/v2/payouts'].post
  assert.equal(get.operationId, 'getV2CreatorsById')
  assert.deepEqual(get.parameters.map((p) => [p.name, p.in, p.required]), [['id', 'path', true], ['fields', 'query', false]])
  assert.equal(must(get.parameters[0]).schema.format, 'uuid')
  assert.equal(post['x-capability'], 'payouts.create'); assert.deepEqual(post.security, [{ bearer: [] }])
  assert.deepEqual(post.parameters, [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 8, maxLength: 128 } }])
  const body = post.requestBody.content['application/json'].schema
  assert.deepEqual(body.required, ['cents', 'creatorId']); assert.deepEqual(body.properties.cents, { type: 'integer', minimum: 0, 'x-minor-units': true })
  assert.deepEqual(body.properties.note.oneOf[1], { type: 'null' })
  assert.deepEqual(d.paths['/v2/webhooks/site'].post.security, []); assert.equal(d.paths['/v2/webhooks/site'].post.parameters.length, 0)
  assert.ok(d.paths['/v2/creators/{id}'].delete.parameters.some((p) => p.name === 'Idempotency-Key'))
  assert.equal(get.responses['default']?.content['application/json'].schema.$ref, '#/components/schemas/Problem')
})

test('planted bugs in the document go RED, each with a precise message', () => {
  const bad = (mut: (d: Doc) => void): string[] => { const d = docTyped(); mut(d); return validateOpenApi(d) }
  assert.deepEqual(bad((d) => { d.paths['/v2/creators/{id}'].get.parameters.shift() }), ['GET /v2/creators/{id}: path parameter {id} is not declared'])
  assert.deepEqual(bad((d) => { d.paths['/v2/board'].get.parameters.push({ name: 'ghost', in: 'path', required: true, schema: { type: 'string' } }) }), ['GET /v2/board: declared path parameter "ghost" is not in the path'])
  assert.deepEqual(bad((d) => { d.paths['/v2/board'].get.operationId = 'postV2Payouts' }), ['POST /v2/payouts: operationId "postV2Payouts" duplicates GET /v2/board'])
  assert.deepEqual(bad((d) => { delete d.components.schemas.Creator }), ['$ref #/components/schemas/Creator does not resolve'])
  assert.deepEqual(bad((d) => { d.paths['/v2/payouts'].post.parameters = [] }), ['POST /v2/payouts: a write needs a required Idempotency-Key header'])
  assert.deepEqual(bad((d) => { d.paths['/v2/board'].get.requestBody = {} }), ['GET /v2/board: GET cannot have a request body'])
  assert.deepEqual(bad((d) => { d.paths['/v2/board'].get.responses = {} }), ['GET /v2/board: at least one response'])
  assert.deepEqual(bad((d) => { d.openapi = '3.0.3' }), ['openapi: expected 3.1.x, got 3.0.3'])
  assert.deepEqual(bad((d) => { d.components.schemas.Payout.properties.cents = { type: 'number' } }), ['components.schemas.Payout.properties.cents: money is integer minor units, never number'])
})

test('Schemathesis command is built only for loopback or dev origins', () => {
  assert.deepEqual(schemathesisCommand('openapi.json', 'http://localhost:8787'), ['schemathesis', 'run', 'openapi.json', '--url', 'http://localhost:8787'])
  assert.deepEqual(schemathesisCommand('openapi.json', 'https://dev.example.com')[4], 'https://dev.example.com')
  assert.throws(() => schemathesisCommand('openapi.json', 'https://app.example.com'), /REFUSED/)
})
