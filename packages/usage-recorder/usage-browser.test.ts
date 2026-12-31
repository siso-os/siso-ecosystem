// Real Chrome, a real server and table, the reading command: what a page sends, and that the page works with the server dead.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { transformSync } from 'esbuild';
import { makeTmp, requireTool } from '../../test-support/harness.ts';
import { createUsage } from './usage.ts';

const file = (name: string): string => readFileSync(new URL(name, import.meta.url), 'utf8');
const SCRIPT = transformSync(file('recorder.ts'), { loader: 'ts', minify: true, format: 'esm', target: 'safari15' }).code;
const HTML = `<!doctype html><title>shop</title><nav><button id="go">Orders</button></nav>
<input id="note" aria-label="Note"><ul><li><button id="ann">Ann Smith</button></ul>
<script type="module">
import { startUsage } from '/recorder.js'
const dead = startUsage({ app: 'shop', endpoint: 'http://127.0.0.1:1/' })
document.getElementById('go').click()
dead.stop()
const usage = startUsage({ app: 'shop', endpoint: '/api/usage' })
document.getElementById('note').value = 'typed secret'
for (const id of ['go', 'note', 'ann']) document.getElementById(id).click()
history.pushState({}, '', '/orders/8812345?secret=1')
await new Promise((done) => { setTimeout(done) })
usage.flush()
while ((await (await fetch('/kept')).text()) === '0');
await fetch('/worked', { method: 'POST' })
</script>`;

test('the recorder is under 3 KB in the browser', () => {
  const bytes = gzipSync(SCRIPT, { level: 9 }).length;
  assert.ok(bytes < 3072, `${bytes} bytes`);
});

test('a page and its presses go from real Chrome to the table and back out of the reading command', async (t) => {
  const chrome = requireTool('google-chrome'), db = new DatabaseSync(':memory:');
  db.exec(file('usage.sql'));
  const usage = createUsage({ query: (sql, values) => Promise.resolve(db.prepare(sql.replaceAll('$', '?')).all(...values)) }, {
    apps: { shop: { pages: ['/', '/orders/:id', '/never'] } },
    who: (r) => ({ id: 'p1', role: r.headers.get('authorization') === 'Bearer reader' ? 'owner' : 'staff' }), mayRead: (p) => p.role === 'owner',
  });
  const rows = (): Record<string, unknown>[] => db.prepare('select kind, page, control, role from usage_event order by at_ms, rowid').all();
  let worked: (said: string) => void = () => {};
  const carriedOn = new Promise<string>((done) => { worked = done; });
  const respond = async (req: IncomingMessage): Promise<Response> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers(Object.entries(req.headers).map(([k, v]): [string, string] => [k, String(v)])), url = req.url ?? '/';
    const body = req.method === 'POST' ? { body: Buffer.concat(chunks) } : {};
    const ours = await usage.handle(new Request(`http://site.test${url}`, { method: req.method ?? 'GET', headers, ...body }));
    if (ours !== null) return ours;
    if (url === '/recorder.js') return new Response(SCRIPT, { headers: { 'content-type': 'text/javascript' } });
    if (url === '/kept') return new Response(String(rows().length));
    if (url === '/worked') worked('worked');
    return url === '/' ? new Response(HTML, { headers: { 'content-type': 'text/html' } }) : new Response('', { status: 404 });
  };
  const server = createServer((req, res) => {
    void respond(req).then(async (r) => res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text()));
  });
  await new Promise<void>((up) => { server.listen(0, '127.0.0.1', up); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const flags = ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${makeTmp(t, 'usage-chrome')}`];
  const p = spawn(chrome, [...flags, `${origin}/`], { stdio: 'ignore' });
  const exited = new Promise<string>((done) => {
    p.on('exit', (code) => { done(`Chrome stopped by itself (${String(code)})`); }).on('error', (e) => { done(e.message); });
  });
  const said = await Promise.race([carriedOn, exited]);
  p.kill();
  await exited;
  assert.equal(said, 'worked', 'the page ran to its end, with a dead server first');
  assert.deepEqual(rows().map((r) => [r['kind'], r['page'], r['control'], r['role']]), [
    ['page', '/', null, 'staff'], ['press', '/', 'Orders', 'staff'], ['press', '/', '[field]', 'staff'], ['press', '/', '[button]', 'staff'],
    ['page', '/orders/:id', null, 'staff'],
  ]);
  assert.doesNotMatch(JSON.stringify(db.prepare('select * from usage_event').all()), /typed|secret|Ann|8812345/);

  const read = async (token: string): Promise<string> => (await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('read.ts', import.meta.url)), '--url', `${origin}/api/usage`, '--days', '1'], { env: { USAGE_TOKEN: token } })).stdout;
  assert.match(await read('reader'), /^1 days: 2 pages opened, 3 presses, 1 people\n[\s\S]*1 {2}shop \/ {2}Orders[\s\S]*Opened by nobody\n {2}shop \/never\n$/);
  await assert.rejects(read('somebody'), /403/);
});
