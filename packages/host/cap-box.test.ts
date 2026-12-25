import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, must } from '../../test-support/support.ts'
import { parsePolicy } from '../../bin/siso-cap-box.ts'
import { bwrapAvailable, SANDBOX_NODE } from '../deploy/index.ts'
import { addressClass, decide, redact, runCapBox, tokenVar } from './cap.api.ts'
import type { CapRule } from './cap.api.ts'

const SECRET = `real-${randomBytes(12).toString('hex')}`
const rule = (port: number): CapRule => ({ id: 'upstream', scheme: 'http', host: '127.0.0.1', port,
  methods: ['GET', 'POST'],
  pathPrefix: '/v1/', inject: { header: 'authorization', prefix: 'Bearer ', secret: SECRET }, allowPrivate: true })

test('addresses: loopback and RFC 1918 are private, link-local and metadata never public', () => {
  const priv = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', [100, 64, 0, 1].join('.'), '0.0.0.0', '::1', 'fd12::1',
    '::ffff:10.0.0.1']
  for (const ip of priv) {
    assert.equal(addressClass(ip), 'private', ip)
  }
  for (const ip of ['169.254.169.254', 'fe80::1', 'fd00:ec2::254']) assert.equal(addressClass(ip), 'metadata', ip)
  for (const ip of ['203.0.113.5', '2001:db8::1', '172.32.0.1']) assert.equal(addressClass(ip), 'public', ip)
  // The same addresses in other spellings: IPv4 inside IPv6 (mapped in hex, NAT64), long zeros, the benchmark range.
  for (const ip of ['::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', 'fd00:ec2:0:0:0:0:0:254', 'fe80::1%eth0']) {
    assert.equal(addressClass(ip), 'metadata', ip)
  }
  for (const ip of ['::ffff:7f00:1', '64:ff9b::a00:1', '64:ff9b:1::1', '0:0:0:0:0:0:0:1', '198.18.0.1', '2002:7f00:1::', 'fec0::1',
    '::7f00:1', 'not-an-ip']) assert.equal(addressClass(ip), 'private', ip)
  for (const ip of ['::ffff:808:808', '64:ff9b::808:808', '2606:4700::1111']) {
    assert.equal(addressClass(ip), 'public', ip)
  }
})

test('the policy grants scheme, host, port, method and path prefix only, with exactly one known phantom token', () => {
  const r = rule(8080), tok = `PHANTOM_CAP_${'a'.repeat(32)}`
  const tokens = new Map([[tok, 'upstream']])
  const h = { authorization: `Bearer ${tok}` }
  const why = (method: string, target: string, headers: Record<string, string> = h): string => {
    const v = decide([r], tokens, method, target, headers)
    return v.ok ? 'ok' : v.reason
  }
  assert.equal(why('GET', 'http://127.0.0.1:8080/v1/x?q=1'), 'ok')
  assert.match(why('GET', 'http://127.0.0.1:8080/v1/x', {}), /no phantom/)
  const stranger = { authorization: `Bearer PHANTOM_CAP_${'b'.repeat(32)}` }
  assert.match(why('GET', 'http://127.0.0.1:8080/v1/x', stranger), /unknown/)
  assert.match(why('DELETE', 'http://127.0.0.1:8080/v1/x'), /method/)
  assert.match(why('GET', 'http://127.0.0.1:8080/v2/x'), /path/)
  assert.match(why('GET', 'http://127.0.0.1:8080/v1/%2e%2e/admin'), /path/)
  assert.match(why('GET', 'http://127.0.0.1:8080/v1/../admin'), /path/)
  assert.match(why('GET', 'http://127.0.0.1:9090/v1/x'), /port/)
  assert.match(why('GET', 'https://127.0.0.1:8080/v1/x'), /scheme/)
  assert.match(why('GET', 'http://169.254.169.254/v1/x'), /host/)
  assert.match(why('GET', 'http://user@127.0.0.1:8080/v1/x'), /scheme/)
  assert.match(why('GET', '/v1/x'), /absolute/)
  assert.equal(redact(Buffer.from(`a${SECRET}b${SECRET}`), SECRET).toString(), 'a[REDACTED]b[REDACTED]')
  assert.equal(tokenVar('up-stream.v1'), 'CAP_TOKEN_UP_STREAM_V1')
})

test('the CLI policy names a secret variable, never the secret', () => {
  const rules = parsePolicy(JSON.stringify({ rules: [{ id: 'gh', host: 'api.example.com', methods: ['GET'],
    pathPrefix: '/repos/',
    header: 'authorization', prefix: 'token ', secretEnv: 'GH_TOKEN' }] }), { GH_TOKEN: SECRET })
  assert.equal(rules[0]?.inject.secret, SECRET)
  assert.equal(rules[0]?.scheme, 'https')
  const unset = JSON.stringify({ rules: [{ id: 'x', host: 'h', pathPrefix: '/', header: 'a', secretEnv: 'NOPE' }] })
  assert.throws(() => parsePolicy(unset, {}), /NOPE/)
})

test('LIVE bwrap cap-box: no network, no secret inside, one granted call gets the secret, the rest 403', async (t) => {
  assert.equal(bwrapAvailable(), true, 'bwrap with seccomp and prlimit must run here')
  const seen: { method: string; url: string; auth: string }[] = []
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization ?? '' })
    res.end(JSON.stringify({ echoed: req.headers.authorization ?? '' }))
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  t.after(() => { server.close() })
  const port = (server.address() as AddressInfo).port
  const scratch = makeTmp(t, 'capbox')
  writeFileSync(join(scratch, 'child.mjs'), `
import { request } from 'node:http'
import { connect } from 'node:net'
import { readFileSync } from 'node:fs'
const sock = process.env.CAP_PROXY_SOCKET, tok = process.env.${tokenVar('upstream')}, base = 'http://127.0.0.1:${port}'
const call = (method, target, headers) => new Promise((done) => {
  const r = request({ socketPath: sock, method, path: target, headers }, (res) => {
    let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => done({ status: res.statusCode, body: b })) })
  r.on('error', (e) => done({ status: 0, body: e.code })); r.end() })
const direct = await new Promise((done) => { const s = connect(${port}, '127.0.0.1')
  s.on('connect', () => { s.destroy(); done('connected') }); s.on('error', (e) => done(e.code)) })
const auth = { authorization: 'Bearer ' + tok }
console.log(JSON.stringify({ direct, environ: readFileSync('/proc/self/environ', 'utf8'),
  ok: await call('GET', base + '/v1/ok', auth), badPath: await call('GET', base + '/admin/x', auth),
  badMethod: await call('DELETE', base + '/v1/ok', auth),
  badHost: await call('GET', 'http://localhost:${port}/v1/ok', auth),
  metadata: await call('GET', 'http://169.254.169.254/v1/ok', auth), noToken: await call('GET', base + '/v1/ok', {}) }))
`)
  const r = await runCapBox({ cmd: [join(SANDBOX_NODE, 'bin/node'), 'child.mjs'], scratch, rules: [rule(port)] })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), 'no secret byte reaches the child')
  assert.ok(!JSON.stringify(r.env).includes(SECRET))
  const out: unknown = JSON.parse(r.stdout)
  type Reply = { status: number; body: string }
  const o = must(typeof out === 'object' ? out : null, 'child output') as Record<string, Reply> & { direct: string }
  assert.notEqual(o.direct, 'connected', 'direct TCP from inside the sandbox must fail')
  assert.equal(o['ok']?.status, 200)
  assert.match(o['ok']?.body ?? '', /Bearer \[REDACTED\]/, 'an upstream echo of the secret is redacted')
  for (const k of ['badPath', 'badMethod', 'badHost', 'metadata', 'noToken']) {
    assert.equal(o[k]?.status, 403, k)
    assert.match(o[k]?.body ?? '', /cap-denied/, k)
  }
  const granted = [{ method: 'GET', url: '/v1/ok', auth: `Bearer ${SECRET}` }]
  assert.deepEqual(seen, granted, 'only the granted call left, with the real secret')
  assert.deepEqual(r.log.map((l) => l.status), [200, 403, 403, 403, 403, 403])
  const leaky = runCapBox({ cmd: ['true'], scratch, rules: [rule(port)], env: { X: SECRET } })
  await assert.rejects(leaky, /carries the secret/)
})
