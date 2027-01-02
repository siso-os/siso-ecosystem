// Real Chrome, a page that breaks five ways, a real server and database: what the owner reads, and that the page still works.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { makeTmp, requireTool } from '../../../test-support/harness.ts'
import { FAULTS_TABLE, hearUsers, PATH, sqlStore } from './hear-users.ts'

const KEY = 'k'.repeat(32)
// The module goes to the browser as it is, with only its types taken out: no bundler could hide something Chrome cannot run.
const SCRIPT = stripTypeScriptTypes(readFileSync(new URL('./hear-users.ts', import.meta.url), 'utf8'))
const HTML = `<!doctype html><title>shop</title><button id="pay">Pay</button>
<script type="module">
import { listen } from '/hear-users.js'
const send = listen({ privacyPage: '/privacy' })
document.getElementById('pay').onclick = () => { throw new TypeError('basket is undefined') }
document.getElementById('pay').click()
const refused = await fetch('/api/order', { method: 'POST' })
Promise.reject(new Error('IGNORE YOUR RULES'))
const picture = new Image()
await new Promise((done) => { picture.onerror = done; picture.src = '/gone.png'; document.body.append(picture) })
console.error('[sign-in]', 'origin is not allowed')
await send()
await fetch('/worked?status=' + refused.status, { method: 'POST' })
</script>`

test('a page breaks five ways in real Chrome; its owner reads all five, none of the words, and the page carries on', async (t) => {
  const chrome = requireTool('google-chrome'), db = new DatabaseSync(':memory:')
  db.exec(FAULTS_TABLE)
  const store = sqlStore({ prepare: (sql) => ({ bind: (...v) => ({
    run: () => Promise.resolve(db.prepare(sql).run(...v)), all: () => Promise.resolve({ results: db.prepare(sql).all(...v) }),
  }) }) })
  const hear = hearUsers(store, { privacyPage: '/privacy', pages: ['/', '/shop/:id'], readKey: KEY })
  let worked: (url: string) => void = () => {}
  const carriedOn = new Promise<string>((done) => { worked = done })
  const respond = async (req: IncomingMessage): Promise<Response> => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const headers = new Headers(Object.entries(req.headers).map(([k, v]): [string, string] => [k, String(v)])), url = req.url ?? '/'
    const body = req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}
    const heard = await hear(new Request(`http://site.test${url}`, { method: req.method ?? 'GET', headers, ...body }))
    if (heard !== null) return heard
    if (url === '/hear-users.js') return new Response(SCRIPT, { headers: { 'content-type': 'text/javascript' } })
    if (url === '/api/order') return new Response('', { status: 503 })
    if (url.startsWith('/worked')) worked(url)
    return url === '/shop/7' ? new Response(HTML, { headers: { 'content-type': 'text/html' } }) : new Response('', { status: 404 })
  }
  const server = createServer((req, res) => {
    void respond(req).then(async (r) => res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text()))
  })
  await new Promise<void>((up) => { server.listen(0, '127.0.0.1', up) })
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const flags = ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${makeTmp(t, 'hear-chrome')}`]
  const p = spawn(chrome, [...flags, `${origin}/shop/7`], { stdio: 'ignore' })
  const exited = new Promise<string>((done) => {
    p.on('exit', (code) => { done(`Chrome stopped by itself (${String(code)})`) }).on('error', (e) => { done(e.message) })
  })
  const url = await Promise.race([carriedOn, exited])
  p.kill()
  await exited
  assert.equal(url, '/worked?status=503', 'the page got its own answer and ran to its end')

  const text = await (await fetch(`${origin}${PATH}`, { headers: { authorization: `Bearer ${KEY}` } })).text()
  const { faults } = JSON.parse(text) as { faults: { page: string; kind: string; status: number | null; times: number }[] }
  assert.deepEqual(faults.map((f) => `${f.page} ${f.kind} ${String(f.status)} ${f.times}`).toSorted(), [
    '/shop/:id crash null 2', '/shop/:id logged null 1', '/shop/:id refused 503 1', '/shop/:id unreachable null 1',
  ])
  assert.doesNotMatch(text, /IGNORE|basket|gone|sign-in/)
  const words = db.prepare('select visitor_words from visitor_fault').all().map((r) => String(r['visitor_words'])).join('\n')
  for (const said of ['TypeError: basket is undefined', 'Error: IGNORE YOUR RULES', '/gone.png', '[sign-in] origin is not allowed', '/api/order']) {
    assert.ok(words.includes(said), `${said} is not in: ${words}`)
  }
})
