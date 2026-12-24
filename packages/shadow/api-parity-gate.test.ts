// api-parity-gate, live: REAL oasdiff on planted breaking specs and REAL Schemathesis + the differential hook against
// two loopback Node HTTP twins in this process (a clean v2, and a v3 that is identical or silently broken).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { makeTmp, put, requireTool } from '../../test-support/harness.ts'
import {
  countOperations, isLoopbackUrl, main, normalizeSchemathesisHeaders, persistRedactedCassette,
  runOasDiff, runSchemathesisDiff, runSchemathesisSingle,
} from './api-parity-gate.ts'

const order = { type: 'object', required: ['id', 'totalCents', 'status'],
  properties: { id: { type: 'integer' }, totalCents: { type: 'integer' }, status: { type: 'string' } } }
const spec = (mutate: (s: { paths: Record<string, unknown> }) => void = () => {}): Record<string, unknown> => {
  const s = { openapi: '3.0.3', info: { title: 'orders', version: '2' }, paths: {
    '/orders/{id}': { get: { operationId: 'getOrder',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 0, maximum: 9 } }],
      responses: { 200: { description: 'ok', content: { 'application/json': { schema: structuredClone(order) } } } } } },
    '/health': { get: { operationId: 'health', responses: { 200: { description: 'ok' } } } },
  } as Record<string, unknown> }
  mutate(s)
  return s
}
const props = (s: { paths: Record<string, unknown> }): Record<string, unknown> => {
  const get = (s.paths['/orders/{id}'] as { get: { responses: { 200: { content: { 'application/json': { schema: typeof order } } } } } }).get
  return get.responses[200].content['application/json'].schema.properties
}

/** A loopback orders API. `broken`: every id drifts: a silent 500, string money, or a status value that changed case. */
async function twin(t: TestContext, broken: boolean): Promise<string> {
  const s: Server = createServer((req, res) => {
    const m = /^\/orders\/(-?\d+)$/.exec((req.url ?? '').split('?')[0] ?? '')
    if (req.url === '/health') { res.writeHead(200).end(); return }
    const id = Number(m?.[1] ?? -1)
    if (!m || id < 0 || id > 9) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}'); return }
    if (broken && id % 3 === 0) { res.writeHead(500).end(); return }
    const body: Record<string, unknown> = { id, totalCents: 1250 + id, status: 'PAID' }
    if (broken && id % 3 === 1) body['totalCents'] = String(body['totalCents'])
    if (broken && id % 3 === 2) body['status'] = 'paid'
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((ok) => { s.listen(0, '127.0.0.1', ok) })
  t.after(() => { s.closeAllConnections(); s.close() })
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}

describe('api-parity-gate', { concurrency: true }, () => {
  test('REAL oasdiff: identical and additive specs PASS (0); int->string money and a removed endpoint FAIL RED (1)', (t) => {
    requireTool('oasdiff')
    const dir = makeTmp(t, 'oasdiff')
    put(dir, {
      'v2.json': spec(), 'same.json': spec(),
      'additive.json': spec((s) => { s.paths['/orders'] = { get: { responses: { 200: { description: 'list' } } } } }),
      'money.json': spec((s) => { props(s)['totalCents'] = { type: 'string' } }),
      'removed.json': spec((s) => { delete s.paths['/health'] }),
    })
    const at = (f: string): string => join(dir, f)
    assert.equal(countOperations(at('v2.json')), 2)
    for (const f of ['same.json', 'additive.json']) assert.deepEqual(runOasDiff(at('v2.json'), at(f)), { exit: 0, tool: 'oasdiff', checked: 2, findings: [] })
    const money = runOasDiff(at('v2.json'), at('money.json'))
    assert.equal(money.exit, 1)
    assert.match(money.findings.join('\n'), /response-property-type-changed[\s\S]*totalCents[\s\S]*integer[\s\S]*string/)
    const removed = runOasDiff(at('v2.json'), at('removed.json'))
    assert.equal(removed.exit, 1)
    assert.match(removed.findings.join('\n'), /api-path-removed[\s\S]*GET \/health/)
  })

  test('fail closed: a missing oasdiff/schemathesis binary, an unreadable spec and a 0-operation spec all exit 2', async (t) => {
    const dir = makeTmp(t, 'oasdiff-missing')
    put(dir, { 'v2.json': spec(), 'empty.json': { openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: {} }, 'bad.json': 'not json' })
    const v2 = join(dir, 'v2.json')
    const missing = runOasDiff(v2, v2, { bin: join(dir, 'no-such-oasdiff') })
    assert.equal(missing.exit, 2)
    assert.match(missing.findings[0] ?? '', /oasdiff is MISSING/)
    assert.equal(runOasDiff(v2, join(dir, 'bad.json')).exit, 2)
    assert.equal(runOasDiff(join(dir, 'empty.json'), join(dir, 'empty.json')).exit, 2)
    const u = 'http://127.0.0.1:9'
    const st = await runSchemathesisDiff({ specPath: v2, baseUrl: u, shadowUrl: u, bin: join(dir, 'no-such-schemathesis') })
    assert.equal(st.exit, 2)
    assert.match(st.findings[0] ?? '', /schemathesis is MISSING/)
    assert.equal(await main(['oasdiff', v2], () => {}), 2)
  })

  test('the fuzzer refuses every non-loopback target BEFORE it runs (a missing binary would say MISSING, not REFUSED)', async (t) => {
    const dir = makeTmp(t, 'st-refuse')
    put(dir, { 'v2.json': spec() })
    for (const bad of ['https://api.example.com', 'http://10.0.0.5:8080', 'http://127.0.0.1.evil.com', 'http://u:p@127.0.0.1:1', 'file:///etc/passwd']) {
      assert.equal(isLoopbackUrl(bad), false, bad)
      const r = await runSchemathesisDiff({ specPath: join(dir, 'v2.json'), baseUrl: 'http://127.0.0.1:9', shadowUrl: bad, bin: join(dir, 'never-run') })
      assert.equal(r.exit, 2)
      assert.match(r.findings[0] ?? '', /^REFUSED/)
    }
    for (const ok of ['http://127.0.0.1:8080/', 'http://localhost:3000', 'http://[::1]:1']) assert.equal(isLoopbackUrl(ok), true, ok)
  })

  test('REAL schemathesis + diff hook: clean v2 vs identical v3 PASSES (0) over >0 generated cases', async (t) => {
    requireTool('schemathesis')
    const dir = makeTmp(t, 'st-clean')
    put(dir, { 'v2.json': spec() })
    const [v2, v3] = await Promise.all([twin(t, false), twin(t, false)])
    const r = await runSchemathesisDiff({ specPath: join(dir, 'v2.json'), baseUrl: v2, shadowUrl: v3 })
    assert.equal(r.exit, 0, r.findings.join('\n'))
    assert.ok(r.checked > 0, `checked ${r.checked}`)
  })

  test('PLANTED: v3 with a silent 500, string money and value drift is caught by all three checks (1), naming paths not values', async (t) => {
    requireTool('schemathesis')
    const dir = makeTmp(t, 'st-broken')
    put(dir, { 'v2.json': spec() })
    const [v2, v3] = await Promise.all([twin(t, false), twin(t, true)])
    const r = await runSchemathesisDiff({ specPath: join(dir, 'v2.json'), baseUrl: v2, shadowUrl: v3 })
    assert.equal(r.exit, 1, r.findings.join('\n'))
    assert.ok(r.checked > 0)
    const all = r.findings.join('\n')
    for (const kind of ['parity_status', 'parity_shape', 'parity_value']) assert.match(all, new RegExp(`Custom check failed: \`${kind}\``))
    assert.match(all, /status v2 200 vs v3 500/)
    assert.match(all, /shape \$\.totalCents int vs str/)
    assert.match(all, /value \$\.(?:status|totalCents) /)
    assert.doesNotMatch(all, /125\d|PAID|paid/, 'zero-PII: findings name paths and types, never values')
  })

  test('shadow hook caches per response (1x shadow replay, not 3x) and fuzz-single checks clean vs broken twin + --help', async (t) => {
    requireTool('schemathesis')
    const dir = makeTmp(t, 'st-single')
    const singleSpec = spec((s) => {
      const get = (s.paths['/orders/{id}'] as { get: { responses: Record<number, unknown> } }).get
      get.responses[404] = { description: 'not found' }
    })
    put(dir, { 'v2.json': spec(), 'single.json': singleSpec })
    const specFile = join(dir, 'v2.json')
    const singleSpecFile = join(dir, 'single.json')
    let baseHits = 0
    let shadowHits = 0
    const countTwin = async (onHit: () => void): Promise<string> => {
      const s: Server = createServer((req, res) => {
        onHit()
        if (req.url === '/health') { res.writeHead(200).end(); return }
        const m = /^\/orders\/(-?\d+)$/.exec((req.url ?? '').split('?')[0] ?? '')
        const id = Number(m?.[1] ?? -1)
        if (!m || id < 0 || id > 9) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"nf"}'); return }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, totalCents: 1250 + id, status: 'PAID' }))
      })
      await new Promise<void>((ok) => { s.listen(0, '127.0.0.1', ok) })
      t.after(() => { s.closeAllConnections(); s.close() })
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
    }
    const [bUrl, sUrl, cleanUrl, brokenUrl] = await Promise.all([
      countTwin(() => { baseHits += 1 }),
      countTwin(() => { shadowHits += 1 }),
      countTwin(() => {}), // the runs below have a server of their own: the two counts are of the replay alone
      twin(t, true),
    ])
    let cliOk = ''
    const [diffRes, singleOk, singleBad, cliExit] = await Promise.all([
      runSchemathesisDiff({ specPath: specFile, baseUrl: bUrl, shadowUrl: sUrl, maxExamples: 10 }),
      runSchemathesisSingle({ specPath: singleSpecFile, url: cleanUrl, maxExamples: 10 }),
      runSchemathesisSingle({ specPath: singleSpecFile, url: brokenUrl, maxExamples: 15 }),
      main(['fuzz-single', singleSpecFile, cleanUrl, '--max-examples=5'], (s) => { cliOk += s }),
    ])
    assert.equal(diffRes.exit, 0, diffRes.findings.join('\n'))
    assert.ok(baseHits > 0 && shadowHits <= baseHits, `expected 1x shadow replay: base=${baseHits}, shadow=${shadowHits}`)

    assert.equal(singleOk.exit, 0, singleOk.findings.join('\n'))
    assert.ok(singleOk.checked > 0)

    assert.equal(singleBad.exit, 1, singleBad.findings.join('\n'))
    assert.ok(singleBad.findings.length > 0)

    const ref = await runSchemathesisSingle({ specPath: specFile, url: 'https://api.example.com', bin: join(dir, 'never') })
    assert.equal(ref.exit, 2)
    assert.match(ref.findings[0] ?? '', /^REFUSED/)

    const miss = await runSchemathesisSingle({ specPath: singleSpecFile, url: bUrl, bin: join(dir, 'no-such-st') })
    assert.equal(miss.exit, 2)
    assert.match(miss.findings[0] ?? '', /schemathesis is MISSING/)

    assert.equal(cliExit, 0, cliOk)
    assert.match(cliOk, /^PASS schemathesis:/)

    let badUsage = ''
    assert.equal(await main(['bogus', singleSpecFile, bUrl], (s) => { badUsage += s }), 2)
    assert.match(badUsage, /^ERROR usage:/)

    let help = ''
    assert.equal(await main(['--help'], (s) => { help += s }), 0)
    assert.match(help, /fuzz-single/)
    assert.match(help, /--stateful/)
    assert.match(help, /--crash-dir=D/)
  })

  test('headers, --stateful, and --crash-dir persist redacted VCR replays and fail closed on invalid headers', async (t) => {
    requireTool('schemathesis')
    assert.deepEqual(normalizeSchemathesisHeaders(['Authorization: Bearer x=1', 'X-Env=dev']), {
      args: ['-H', 'Authorization: Bearer x=1', '-H', 'X-Env: dev'],
      values: ['Bearer x=1', 'dev'],
    })
    for (const bad of ['NoSep', ':val', 'Bad Name: 1', 'X-A: 1\r\nX-B: 2']) {
      const parsed = normalizeSchemathesisHeaders([bad])
      assert.ok('error' in parsed, bad)
    }

    const dir = makeTmp(t, 'st-auth-crash')
    const authSpec = spec((s) => {
      const get = (s.paths['/orders/{id}'] as { get: { responses: Record<number, unknown> } }).get
      get.responses[404] = { description: 'not found' }
    })
    put(dir, { 'auth.json': authSpec })
    const specFile = join(dir, 'auth.json')
    const rawToken = randomBytes(12).toString('hex')
    const authScheme = 'Bearer'
    const secretTok = `${authScheme} ${rawToken}`
    const rawCookie = `sid=${randomBytes(8).toString('hex')}`

    const badHdrDiff = await runSchemathesisDiff({
      specPath: specFile, baseUrl: 'http://127.0.0.1:9', shadowUrl: 'http://127.0.0.1:9', headers: ['Bad Header: 1'], bin: join(dir, 'never'),
    })
    assert.equal(badHdrDiff.exit, 2)
    assert.match(badHdrDiff.findings[0] ?? '', /invalid --header/)
    const badHdrSingle = await runSchemathesisSingle({ specPath: specFile, url: 'http://127.0.0.1:9', headers: ['Bad\nName: 1'], bin: join(dir, 'never') })
    assert.equal(badHdrSingle.exit, 2)

    const mkAuthServer = async (broken: boolean): Promise<string> => {
      const s: Server = createServer((req, res) => {
        if (req.headers['authorization'] !== secretTok) {
          res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauth"}')
          return
        }
        if (req.url === '/health') { res.writeHead(200).end(); return }
        const m = /^\/orders\/(-?\d+)$/.exec((req.url ?? '').split('?')[0] ?? '')
        const id = Number(m?.[1] ?? -1)
        if (!m || id < 0 || id > 9) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"nf"}'); return }
        if (broken) { res.writeHead(500).end(); return }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, totalCents: 1250 + id, status: 'PAID' }))
      })
      await new Promise<void>((ok) => { s.listen(0, '127.0.0.1', ok) })
      t.after(() => { s.closeAllConnections(); s.close() })
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
    }
    const [cleanAuthUrl, brokenAuthUrl] = await Promise.all([mkAuthServer(false), mkAuthServer(true)])

    // Four fuzz runs, each with a folder of its own, side by side; what each must say is asserted below.
    const cleanCrash = join(dir, 'clean-crashes'), diffCrash = join(dir, 'diff-crashes'), badCrash = join(dir, 'bad-crashes')
    let cliOut = '', diffCliOut = ''
    const [unauth, cleanExit, diffExit, badRes] = await Promise.all([
      runSchemathesisSingle({ specPath: specFile, url: cleanAuthUrl, maxExamples: 5 }),
      main([
        'fuzz-single', specFile, cleanAuthUrl, '--max-examples=5', '--stateful', `--header=Authorization:${secretTok}`, `--crash-dir=${cleanCrash}`,
      ], (s) => { cliOut += s }),
      main(
        ['fuzz', specFile, cleanAuthUrl, brokenAuthUrl, '--max-examples=5', '--seed=1', `--header=Authorization:${secretTok}`, `--crash-dir=${diffCrash}`],
        (s) => { diffCliOut += s },
      ),
      runSchemathesisSingle({
        specPath: specFile, url: brokenAuthUrl, maxExamples: 5,
        headers: [`Authorization:${secretTok}`, `Cookie: ${rawCookie}`], crashDir: badCrash,
      }),
    ])

    // Without auth header -> 401 undeclared status -> FAIL (1)
    assert.equal(unauth.exit, 1, unauth.findings.join('\n'))

    // With auth header + stateful + crashDir on clean server -> PASS (0) and no replay file written
    assert.equal(cleanExit, 0, cliOut)
    assert.equal(existsSync(join(cleanCrash, 'schemathesis-replay.yaml')), false)

    // Unit test persistRedactedCassette across nested dirs + list/inline/literal redaction + 0600 perms
    const rawVcr = join(dir, 'raw.yaml')
    const nestedOut = join(dir, 'nested', 'replays')
    const litVal = `lit-${randomBytes(6).toString('hex')}`
    writeFileSync(
      rawVcr,
      `command: "schemathesis run -H X-Lit: ${litVal}"\nheaders:\n  "Authorization":\n  - "Tok-A"\n  x-api-key: "Key-B"\n  X-Lit: ${litVal}\n`,
    )
    const persisted = persistRedactedCassette(rawVcr, nestedOut, [litVal])
    assert.ok(persisted !== null && existsSync(persisted))
    const pText = readFileSync(persisted, 'utf8')
    assert.equal(pText.includes('Tok-A'), false)
    assert.equal(pText.includes('Key-B'), false)
    assert.equal(pText.includes(litVal), false)
    assert.equal(pText.includes('undefined'), false)
    assert.match(pText, /"Authorization":\n  - "\[REDACTED\]"/)
    assert.match(pText, /x-api-key: "\[REDACTED\]"/)
    assert.match(pText, /-H X-Lit: \[REDACTED\]/)
    if (process.platform !== 'win32') assert.equal(statSync(persisted).mode & 0o777, 0o600)

    // Differential fuzz with crashDir on broken shadow persists redacted replay cassette and reports it
    assert.equal(diffExit, 1, diffCliOut)
    assert.match(diffCliOut, /replay saved: .*schemathesis-replay\.yaml/)
    const diffReplay = join(diffCrash, 'schemathesis-replay.yaml')
    assert.equal(existsSync(diffReplay), true)
    assert.equal(readFileSync(diffReplay, 'utf8').includes(rawToken), false)

    // With auth header + crashDir on broken server -> FAIL (1), redacted replay cassette persisted at mode 0600
    assert.equal(badRes.exit, 1, badRes.findings.join('\n'))
    const replayFile = join(badCrash, 'schemathesis-replay.yaml')
    assert.equal(existsSync(replayFile), true, badRes.findings.join('\n'))
    assert.match(badRes.findings.join('\n'), /replay saved: .*schemathesis-replay\.yaml/)
    const cassette = readFileSync(replayFile, 'utf8')
    assert.equal(cassette.includes(rawToken), false, 'secret auth header must be redacted from saved cassette')
    assert.equal(cassette.includes(rawCookie), false, 'secret cookie header must be redacted from saved cassette')
    assert.match(cassette, /\[REDACTED\]/)
    if (process.platform !== 'win32') assert.equal(statSync(replayFile).mode & 0o077, 0)
  })
})
