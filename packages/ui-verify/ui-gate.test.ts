// ui-gate, live: REAL Bombadil against loopback pages served from this process (a planted uncaught exception and its
// clean twin), REAL odiff on PNGs generated here (identical pair, one shifted pixel), and the CSP lint on bad vs clean.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { mapBounded } from '../contract/contract.api.ts'
import { makeTmp, requireTool } from '../../test-support/harness.ts'
import { bombadilArgs, lintCsp, main, runBombadil, runOdiff } from './ui-gate.ts'

const page = (onClick: string): string => `<!doctype html><html><head><title>shop</title></head><body><h1>Shop</h1>
<button id="buy">Buy</button><a href="/">home</a><p id="out"></p>
<script>document.getElementById('buy').addEventListener('click', () => { ${onClick} })</script></body></html>`

async function serve(t: TestContext, html: string, onFirstHit?: () => void): Promise<string> {
  let seen = false
  const s = createServer((_req, res) => {
    if (!seen) { seen = true; onFirstHit?.() }
    res.writeHead(200, { 'content-type': 'text/html' }).end(html)
  })
  await new Promise<void>((ok) => { s.listen(0, '127.0.0.1', ok) })
  t.after(() => { s.closeAllConnections(); s.close() })
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/`
}

/** An 8x8 RGBA PNG, white, with one black pixel at (x, y). */
function png(x: number, y: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const td = Buffer.concat([Buffer.from(type), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4)
    len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(8, 4); ihdr.set([8, 6, 0, 0, 0], 8)
  const raw = Buffer.alloc(8 * (1 + 8 * 4), 255)
  for (let r = 0; r < 8; r++) raw[r * 33] = 0
  raw.set([0, 0, 0, 255], y * 33 + 1 + x * 4)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** Bombadil or its Chrome still running from a gate run: their TMPDIR (and Chrome's profile) is the gate's bedrock-bombadil-* dir. */
const STRAY = '^(/[^-]*(bombadil|Chrome)|node [^ ]*bombadil).* .*bedrock-bombadil-'
const strayBrowsers = (): string[] => spawnSync('pgrep', ['-fl', STRAY], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.trim() !== '')

describe('ui-gate', { concurrency: true }, () => {
  test('dev-fuzz-guard refuses prod / non-loopback URLs BEFORE Bombadil launches (exit 2, launched false)', async (t) => {
    const never = join(makeTmp(t, 'bombadil-refuse'), 'bombadil-would-say-missing')
    const urls = ['https://app.example.com/', 'https://shop.example.org', 'http://10.1.2.3/', 'http://dev.example.com.evil.com/']
    await mapBounded(urls, urls.length, async (url) => {
      const r = await runBombadil(url, { bin: never })
      assert.deepEqual([r.exit, r.launched], [2, false], url)
      assert.match(r.findings[0] ?? '', /^dev-fuzz-guard: REFUSED/, url)
    })
    assert.equal((await runBombadil('http://127.0.0.1:9/', { timeLimit: '999s', bin: never })).exit, 2)
  })

  test('fail closed: missing bombadil / odiff, no pairs and a missing image all exit 2', async (t) => {
    const dir = makeTmp(t, 'ui-missing')
    writeFileSync(join(dir, 'a.png'), png(1, 1))
    const b = await runBombadil('http://127.0.0.1:9/', { bin: join(dir, 'no-bombadil') })
    assert.equal(b.exit, 2); assert.match(b.findings[0] ?? '', /bombadil is MISSING/)
    const o = runOdiff([[join(dir, 'a.png'), join(dir, 'a.png')]], { bin: join(dir, 'no-odiff') })
    assert.equal(o.exit, 2); assert.match(o.findings[0] ?? '', /odiff is MISSING/)
    assert.equal(runOdiff([]).exit, 2)
    assert.equal(runOdiff([[join(dir, 'a.png'), join(dir, 'gone.png')]]).exit, 2)
    assert.equal(await main(['nope'], () => {}), 2)
  })

  test('a page that only loaded is not clean: one state and no violation is exit 2, a second state makes it 0', async (t) => {
    const dir = makeTmp(t, 'ui-one-state'), bin = join(dir, 'bombadil')
    const explores = (states: number): void => {
      writeFileSync(bin, `#!/bin/sh\nif [ "$1" = trace ]; then printf '${'{}\\n'.repeat(states)}'; else : > "$PWD/trace.bin"; fi\n`)
      chmodSync(bin, 0o755)
    }
    explores(1)
    const loaded = await runBombadil('http://127.0.0.1:9/', { bin })
    assert.deepEqual([loaded.exit, loaded.launched], [2, true])
    assert.match(loaded.findings[0] ?? '', /loaded the page and pressed nothing.*--time-limit/)
    const trace = join(dir, 'old.bin')
    writeFileSync(trace, 'x')
    assert.equal((await runBombadil('http://127.0.0.1:9/', { bin, reproduce: trace })).exit, 0, 'a replay presses what the trace says, even nothing')
    explores(2)
    const pressed = await runBombadil('http://127.0.0.1:9/', { bin })
    assert.deepEqual([pressed.exit, pressed.checked], [0, 2])
  })

  test('REAL bombadil: a PLANTED uncaught exception FAILS RED (1); the clean twin PASSES (0); no browser is left', async (t) => {
    requireTool('bombadil')
    assert.deepEqual(bombadilArgs('http://127.0.0.1:1/', '5s', '/x/t.bin'),
      ['browser', 'test', '--headless', '--exit-on-violation', '--time-limit', '5s', '--output-path', '/x/t.bin', 'http://127.0.0.1:1/'])
    let onBadHit: () => void = () => {}
    const badLoaded = new Promise<void>((ok) => { onBadHit = ok })
    const [bad, good] = await Promise.all([serve(t, page("throw new Error('planted uncaught')"), onBadHit),
      serve(t, page("document.getElementById('out').textContent = 'ok'"))])
    const traceDir = makeTmp(t, 'bombadil-traces')
    const cleanTraceDir = makeTmp(t, 'bombadil-clean-traces')
    // Start the crashing page alone so Chrome pays its cold start once; once its first HTTP request lands, Chrome is warm in
    // page cache and the clean twin runs beside the rest of the crash run without starving its own time limit.
    const redP = runBombadil(bad, { timeLimit: '240s', traceDir, headers: ['X-Trace-Test=1'] })
    await Promise.race([badLoaded, redP])
    const greenP = runBombadil(good, { timeLimit: process.env['CI'] ? '12s' : '6s', traceDir: cleanTraceDir })
    const [red, green] = await Promise.all([redP, greenP])
    assert.equal(red.exit, 1, `${red.checked} states: ${red.findings.join('\n')}`)
    assert.ok(red.checked > 0)
    assert.match(red.findings.join('\n'), /finding 1 violation[\s\S]*Uncaught Error: planted uncaught/)
    assert.match(red.findings.join('\n'), /trace saved: .*bombadil-trace\.bin \(reproduce with --reproduce=/)
    const savedTrace = join(traceDir, 'bombadil-trace.bin')
    assert.equal(existsSync(savedTrace), true)
    if (process.platform !== 'win32') assert.equal(statSync(savedTrace).mode & 0o777, 0o600)
    assert.equal(green.exit, 0, green.findings.join('\n'))
    assert.ok(green.checked > 1, `explored ${green.checked} states`)
    assert.equal(existsSync(join(cleanTraceDir, 'bombadil-trace.bin')), false, 'clean run must not write a failure trace')
    assert.deepEqual(strayBrowsers(), [])
  })

  test('REAL odiff: an identical pair PASSES (0); a pair with one shifted pixel FAILS (1) and writes a diff image', (t) => {
    requireTool('odiff')
    const dir = makeTmp(t, 'odiff')
    for (const [f, x] of [['a.png', 2], ['same.png', 2], ['shifted.png', 3]] as const) writeFileSync(join(dir, f), png(x, 4))
    assert.deepEqual(runOdiff([[join(dir, 'a.png'), join(dir, 'same.png')]]), { exit: 0, tool: 'odiff', checked: 1, findings: [], launched: true })
    const r = runOdiff([[join(dir, 'a.png'), join(dir, 'same.png')], [join(dir, 'a.png'), join(dir, 'shifted.png')]], { diffDir: dir })
    assert.equal(r.exit, 1)
    assert.equal(r.checked, 2)
    assert.equal(r.findings.length, 1)
    assert.match(r.findings[0] ?? '', /shifted\.png: pixels differ \(2;/)
  })

  test('CSP lint: unsafe-inline, a bare https: source, no frame-ancestors and no object-src are flagged; a strict policy passes', () => {
    const bad = lintCsp("default-src 'self'; script-src 'self' 'unsafe-inline' https:")
    assert.equal(bad.exit, 1)
    assert.deepEqual(bad.findings, ["script sources allow 'unsafe-inline'", 'script sources allow https:',
      "object-src is 'self': set object-src 'none'", "frame-ancestors is missing: clickjacking (set frame-ancestors 'none' or 'self')"])
    assert.equal(lintCsp('').exit, 1)
    assert.deepEqual(lintCsp("default-src 'self'; script-src 'self' 'nonce-r4nd0m'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"),
      { exit: 0, tool: 'csp', checked: 5, findings: [], launched: false })
  })

  test('bombadilArgs forwards viewport/spec/reproduce/cookies/headers; cookie-file enforces 0600; --help exits 0', async (t) => {
    assert.deepEqual(
      bombadilArgs('http://127.0.0.1:1/', '10s', '/x/t.bin', {
        width: 390, height: 844, spec: '/x/spec.ts', cookies: ['sid=1'], headers: ['X-Test=1'],
      }),
      [
        'browser', 'test', '--headless', '--exit-on-violation', '--time-limit', '10s',
        '--width', '390', '--height', '844', '--cookie', 'sid=1', '--header', 'X-Test=1',
        '--output-path', '/x/t.bin', 'http://127.0.0.1:1/', '/x/spec.ts',
      ],
    )
    assert.deepEqual(
      bombadilArgs('http://127.0.0.1:1/', '10s', '/x/t.bin', { reproduce: '/x/old.bin' }),
      ['browser', 'test', '--headless', '--reproduce', '/x/old.bin', '--output-path', '/x/t.bin', 'http://127.0.0.1:1/'],
    )
    const dir = makeTmp(t, 'ui-cookie')
    const wide = join(dir, 'cookies.txt')
    writeFileSync(wide, 'sid=test\n')
    chmodSync(wide, 0o644)
    const badPerm = await runBombadil('http://127.0.0.1:9/', { cookieFile: wide, bin: join(dir, 'never') })
    assert.equal(badPerm.exit, 2)
    assert.match(badPerm.findings[0] ?? '', /mode 0600/)
    const badDim = await runBombadil('http://127.0.0.1:9/', { width: 100, bin: join(dir, 'never') })
    assert.equal(badDim.exit, 2)
    assert.match(badDim.findings[0] ?? '', /--width/)
    let help = ''
    assert.equal(await main(['--help'], (s) => { help += s }), 0)
    assert.match(help, /--width=W/)
    assert.match(help, /--trace-dir=D/)
    assert.ok(statSync(wide).size > 0)
  })
})
