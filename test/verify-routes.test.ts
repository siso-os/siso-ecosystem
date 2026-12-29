import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';

async function verify(url: string, config: string) {
  const child = spawn(process.execPath, ['bin/siso.ts', 'verify-routes', '--url', url, '--config', config, '--json']);
  let text = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { text += chunk; });
  const [status] = await once(child, 'close');
  return { status, report: parseJson(text) };
}

test('route checks refuse a missing header and wrong access status without following redirects', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'contracts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'contract.json');
  writeFileSync(config, JSON.stringify({ routes: [
    { path: '/ready', status: 200, headers: { 'Cache-Control': 'no-store' } },
    { path: '/account', status: 401 },
  ] }));
  let broken = false;
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    if (req.url === '/account') res.writeHead(broken ? 302 : 401, { location: '/elsewhere' });
    else if (!broken) res.setHeader('cache-control', 'no-store');
    res.end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  assert.deepEqual(await verify(origin, config), { status: 0, report: { verdict: 'pass', checked: 2, failures: [] } });
  broken = true;
  assert.deepEqual(await verify(origin, config), { status: 1, report: { verdict: 'refused', checked: 2, failures: [
    'GET /ready: missing or incorrect Cache-Control', 'GET /account: expected 401, received 302',
  ] } });
  assert.equal((await verify('https://example.org', config)).status, 2);
  writeFileSync(config, '{"routes":[]}');
  assert.equal((await verify(origin, config)).status, 2);
  assert.deepEqual(seen, ['/ready', '/account', '/ready', '/account']);
});
