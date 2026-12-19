// smoke.test: unit & LIVE agent-browser tests for siso-ui smoke (clean twin PASS, planted defects FAIL).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { requireTool } from '../../test-support/harness.ts';
import { createAgentBrowserDriver } from './agent-browser-driver.ts';
import { HttpDriver, runCli } from './siso-ui.ts';
import {
  formatSmokeReport,
  isDestructiveLabel,
  parseRoutes,
  parseViewports,
  runSmoke,
} from './smoke.ts';

async function serveHtml(t: TestContext, routes: Record<string, string>): Promise<string> {
  const srv = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const html = routes[path];
    if (html === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise<void>((ok) => { srv.listen(0, '127.0.0.1', ok); });
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

test('smoke parsers validate viewports, routes, destructive labels, and refuse LIVE hosts', async () => {
  assert.deepEqual(parseViewports(undefined), [{ width: 1280, height: 800 }, { width: 390, height: 844 }]);
  assert.deepEqual(parseViewports('800x600,390x844'), [{ width: 800, height: 600 }, { width: 390, height: 844 }]);
  for (const bad of ['wide', '100x800', '5000x800', '1280x99']) {
    assert.throws(() => parseViewports(bad), /invalid viewport|out of range/, bad);
  }
  assert.deepEqual(parseRoutes(undefined), ['']);
  assert.deepEqual(parseRoutes('/,/board'), ['/', '/board']);
  for (const bad of ['//evil.example/x', 'https://evil.example/', 'board']) {
    assert.throws(() => parseRoutes(bad), /REFUSED route/, bad);
  }
  for (const d of ['Delete order', 'Remove item', 'Sign out', 'Log out', 'Pay $50', 'Refund', 'Purge cache']) {
    assert.equal(isDestructiveLabel(d), true, d);
  }
  for (const s of ['Orders', 'Refresh', 'Filter', 'Switch tab', 'Open details']) {
    assert.equal(isDestructiveLabel(s), false, s);
  }
  const unusedDriver = new HttpDriver(() => Promise.reject(new Error('must not fetch')));
  await assert.rejects(() => runSmoke({ url: 'https://app.example.com/', driver: unusedDriver }), /REFUSED/);
});

test('smoke http fallback catches blank HTML, missing img src, unlabeled button, and passes clean page', async (t) => {
  const origin = await serveHtml(t, {
    '/clean': '<!doctype html><html><body><h1>Orders</h1><button>Refresh</button></body></html>',
    '/bad': '<!doctype html><html><body><img><button></button></body></html>',
  });
  const ok = await runSmoke({ url: `${origin}/clean`, driver: new HttpDriver() });
  assert.equal(ok.ok, true, formatSmokeReport(ok));
  assert.match(formatSmokeReport(ok), /^PASS siso-ui smoke \(http\): 1 route\(s\) x 1 viewport\(s\), 0 click\(s\), 0 finding\(s\)/);

  const bad = await runSmoke({ url: `${origin}/bad`, driver: new HttpDriver() });
  assert.equal(bad.ok, false);
  const codes = new Set(bad.findings.map((f) => f.code));
  assert.ok(codes.has('blank-root') && codes.has('broken-image') && codes.has('unlabeled-control'), [...codes].join(','));
});

test('LIVE agent-browser smoke: clean twin PASSES (0) and skips destructive button; planted defects FAIL (1)', async (t) => {
  requireTool('agent-browser');
  const cleanHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;padding:16px;font-family:sans-serif}main{max-width:100%}</style></head>
<body><main><h1>Clean Board</h1><p id="msg">Ready</p>
<button id="ok">Refresh</button><button id="del">Delete everything</button>
<script>
document.getElementById('ok').addEventListener('click', () => { document.getElementById('msg').textContent = 'Refreshed'; });
document.getElementById('del').addEventListener('click', () => { throw new Error('destructive button must never be clicked'); });
</script></main></body></html>`;

  const defectHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0}.wide{width:700px;height:20px;background:#ccc}.off{position:absolute;left:520px;top:10px}</style></head>
<body><main><h1>Broken Board</h1><div class="wide">overflow</div>
<img src="/does-not-exist.png" width="40" height="40">
<button style="width:24px;height:24px"></button>
<button class="off">Clipped CTA</button>
<button id="boom">Trigger</button>
<script>
setTimeout(() => { throw new Error('planted-load-err'); }, 5);
document.getElementById('boom').addEventListener('click', () => { throw new Error('planted-click-err'); });
</script></main></body></html>`;

  const origin = await serveHtml(t, { '/clean': cleanHtml, '/defect': defectHtml });

  let okOut = '';
  let okErr = '';
  const okCode = await runCli(
    ['smoke', '--driver', 'agent-browser', '--url', `${origin}/clean`, '--viewports', '1280x800,390x844', '--max-clicks', '3'],
    {
      out: (s) => { okOut += s; },
      err: (s) => { okErr += s; },
      makeDriver: () => Promise.resolve(createAgentBrowserDriver()),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(okCode, 0, `${okOut}\n${okErr}`);
  assert.match(okOut, /^PASS siso-ui smoke \(agent-browser\): 1 route\(s\) x 2 viewport\(s\), 1 click\(s\), 0 finding\(s\)/);

  let badOut = '';
  const badCode = await runCli(
    ['smoke', '--driver', 'agent-browser', '--url', `${origin}/defect`, '--viewports', '390x844', '--max-clicks', '2', '--json'],
    {
      out: (s) => { badOut += s; },
      err: () => undefined,
      makeDriver: () => Promise.resolve(createAgentBrowserDriver()),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(badCode, 1, badOut);
  const rep = JSON.parse(badOut) as { ok: boolean; findings: Array<{ code: string; detail: string }> };
  assert.equal(rep.ok, false);
  const codes = new Set(rep.findings.map((f) => f.code));
  for (const want of ['horizontal-overflow', 'broken-image', 'unlabeled-control', 'clipped-interactive', 'click-error']) {
    assert.ok(codes.has(want), `missing ${want} in ${JSON.stringify(rep.findings)}`);
  }
});
