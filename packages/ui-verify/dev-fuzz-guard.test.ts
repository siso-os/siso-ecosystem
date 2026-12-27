import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { must } from '../../test-support/support.ts'
import { assertDrillOrigin, assertLoopbackOrigin, buildCommand, classifyOrigin, main, type Plan } from './dev-fuzz-guard.ts'

const REFUSED = [
  'https://app.example.com', 'https://app.example.com/board', 'https://streaming.example.com', 'https://stream.example.com', 'https://models.example.com/x',
  'https://example.com', 'https://APP.EXAMPLE.COM', 'https://app.example.com.', 'https://app.example.com:8443/', 'http://app.example.com',
  'https://dev.example.com@app.example.com/', 'https://dev.example.com:x@app.example.com/', 'https://dev.example.com@127.0.0.1/',
  'https://dev.example.com.evil.com', 'https://evildev.example.com.example.org', 'https://notdev.example.com', 'https://x.example.com', 'https://devexample.com',
  'https://example.com', 'http://8.8.8.8', 'http://0.0.0.0', 'http://[::]', 'http://10.0.0.5', 'http://192.168.1.2:3000', 'http://127.0.0.1.nip.io', 'file:///etc/passwd', 'javascript:alert(1)', 'ftp://localhost', 'not a url', '', 'localhost:3000',
]
const ALLOWED = ['http://localhost:3000', 'http://127.0.0.1:5173/board/', 'http://127.1.2.3', 'http://[::1]:8080', 'http://app.localhost:3000', 'https://dev.example.com', 'https://dev.example.com/model/', 'https://DEV.example.com.', 'https://drill1.dev.example.com', 'http://2130706433/', 'http://0x7f.1/']

test('every LIVE, userinfo-trick, lookalike, public, private and non-http origin is REFUSED', () => {
  for (const u of REFUSED) { const v = classifyOrigin(u); assert.equal(v.allowed, false, `${u} must be refused (${v.reason})`) }
})
test('only loopback and dev.* are allowed (including normalised decimal/hex loopback)', () => {
  for (const u of ALLOWED) { const v = classifyOrigin(u); assert.equal(v.allowed, true, `${u}: ${v.reason}`) }
  assert.equal(classifyOrigin('https://dev.example.com').kind, 'dev'); assert.equal(classifyOrigin('http://localhost').kind, 'loopback'); assert.equal(classifyOrigin('https://app.example.com').kind, 'live')
  assert.throws(() => assertDrillOrigin('https://models.example.com'), /REFUSED .*LIVE/)
})

test('the command carries real bombadil 0.8 flags and the time limit; bad limits are refused', () => {
  const p = buildCommand('http://localhost:3000', '45s')
  assert.deepEqual(p, { cmd: 'bombadil', args: ['browser', 'test', '--headless', '--exit-on-violation', '--time-limit', '45s', 'http://localhost:3000'] })
  for (const t of ['5h', 'abc', '10m', '999s']) assert.throws(() => buildCommand('http://localhost:3000', t), /time-limit/, t)
})

test('main(): a refused URL never reaches run(); an allowed one does; extra or hidden URLs are refused', () => {
  const ran: Plan[] = [], err: string[] = [], out: string[] = []
  const io = { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s), run: (p: Plan) => { ran.push(p); return 0 } }
  assert.equal(main(['https://app.example.com'], io), 1)
  assert.equal(main(['https://streaming.example.com', '--time-limit=5s'], io), 1)
  assert.equal(main(['http://localhost:3000', 'https://app.example.com'], io), 1)
  assert.equal(main(['http://localhost:3000', '--origin=https://app.example.com'], io), 1)
  assert.equal(main([], io), 1)
  assert.equal(ran.length, 0, 'nothing launched'); assert.ok(err.every((e) => /REFUSED/.test(e)))
  assert.equal(main(['http://localhost:3000', '--dry-run'], io), 0); assert.equal(ran.length, 0); assert.match(must(out[0]), /^bombadil browser test/)
  assert.equal(main(['https://dev.example.com'], io), 0); assert.equal(ran.length, 1)
})

test('CLI end to end: a fake bombadil on PATH is never started for LIVE (exit 1) and is started for loopback', () => {
  const d = mkdtempSync(join(tmpdir(), 'fuzz-guard-'))
  const marker = join(d, 'launched')
  try {
    writeFileSync(join(d, 'bombadil'), `#!/bin/sh\necho "$@" > ${marker}\nexit 0\n`); chmodSync(join(d, 'bombadil'), 0o755)
    const cli = new URL('./dev-fuzz-guard.ts', import.meta.url).pathname
    const run = (url: string) => spawnSync(process.execPath, [cli, url], { encoding: 'utf8', env: { PATH: `${d}:/usr/bin`, HOME: d } })
    for (const url of ['https://app.example.com', 'https://streaming.example.com', 'https://models.example.com', 'https://dev.example.com@app.example.com']) {
      const r = run(url)
      assert.equal(r.status, 1, url); assert.match(r.stderr, /REFUSED/); assert.equal(existsSync(marker), false, `${url}: the browser must not launch`)
    }
    const ok = run('http://localhost:4173')
    assert.equal(ok.status, 0, ok.stderr); assert.equal(existsSync(marker), true)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('SISO_DEV_HOSTS allows only explicit dev.* hosts; apex/non-dev still refused; SISO_LIVE_HOSTS always wins', () => {
  const env = {
    SISO_DEV_HOSTS: 'dev.tenant.net,dev-staging.tenant.net,app.tenant.net,tenant.net,dev.live.net',
    SISO_LIVE_HOSTS: 'dev.live.net,dev.example.com',
  }
  assert.equal(classifyOrigin('https://dev.tenant.net/board', env).allowed, true)
  assert.equal(classifyOrigin('https://dev.tenant.net/board', env).kind, 'dev')
  assert.equal(classifyOrigin('https://dev-staging.tenant.net/', env).allowed, true)
  assert.equal(classifyOrigin('https://app.tenant.net/', env).allowed, false, 'non-dev host refused even if listed in SISO_DEV_HOSTS')
  assert.equal(classifyOrigin('https://tenant.net/', env).allowed, false, 'apex refused even if listed in SISO_DEV_HOSTS')
  assert.equal(classifyOrigin('https://dev.live.net/', env).allowed, false, 'SISO_LIVE_HOSTS beats SISO_DEV_HOSTS')
  assert.equal(classifyOrigin('https://dev.live.net/', env).kind, 'live')
  assert.equal(classifyOrigin('https://dev.example.com/', env).allowed, false, 'SISO_LIVE_HOSTS beats built-in dev.example.com')
  assert.equal(classifyOrigin('https://dev.tenant.net/', {}).allowed, false, 'unlisted external dev host refused by default')
})

test('assertLoopbackOrigin allows only loopback and refuses dev.* and SISO_DEV_HOSTS too', () => {
  for (const ok of ['http://127.0.0.1:4100', 'http://localhost:8080', 'http://[::1]:3000', 'http://app.localhost:5173']) {
    assert.equal(assertLoopbackOrigin(ok).kind, 'loopback', ok)
  }
  for (const no of ['https://dev.example.com', 'https://app.example.com', 'https://dev.tenant.net', 'http://10.0.0.2:8080', 'https://localhost@example.com']) {
    assert.throws(() => assertLoopbackOrigin(no, { SISO_DEV_HOSTS: 'dev.tenant.net' }), /REFUSED .*loopback only/, no)
  }
})
