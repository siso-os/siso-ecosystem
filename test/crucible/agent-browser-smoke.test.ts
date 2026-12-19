// Live Chromium crucible tests for agent-browser aria-click full-tree diff and siso-ui smoke.
// Runs under `npm run crucible` on hosts where `agent-browser` is installed.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createAgentBrowserDriver } from '../../packages/ui-verify/agent-browser-driver.ts';
import { runCli } from '../../packages/ui-verify/siso-ui.ts';
import { requireTool } from '../../test-support/harness.ts';

async function serveRoutes(t: TestContext, routes: Record<string, string>): Promise<string> {
  const srv = createServer((req, res) => {
    const html = routes[(req.url ?? '/').split('?')[0] ?? '/'];
    if (html === undefined) { res.writeHead(404).end('nf'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise<void>((ok) => { srv.listen(0, '127.0.0.1', ok); });
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

test('LIVE agent-browser: aria-click catches non-interactive DOM text update via full-tree diff', async (t) => {
  requireTool('agent-browser');
  const origin = await serveRoutes(t, {
    '/': `<!doctype html><html><body><h1>Demo</h1><p id="st">Ready</p><button id="go">Go</button>
<script>document.getElementById('go').addEventListener('click', () => {
  document.getElementById('st').textContent = 'Updated-42';
});</script></body></html>`,
  });
  let out = '';
  let err = '';
  const code = await runCli(['aria-click', '--driver', 'agent-browser', '--url', `${origin}/`, '--name', 'Go'], {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    makeDriver: () => Promise.resolve(createAgentBrowserDriver()),
    fetch: () => Promise.reject(new Error('unused')),
  });
  assert.equal(code, 0, err);
  assert.match(out, /Updated-42/, `expected non-interactive text diff in output, got:\n${out}`);
});

test('LIVE agent-browser smoke: clean twin (with aria-hidden honeypot) PASSES; planted defects FAIL', async (t) => {
  requireTool('agent-browser');
  const cleanHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;padding:16px}.hp{position:absolute;left:-9999px}</style></head>
<body><main><h1>Clean Board</h1><p id="msg">Ready</p>
<div class="hp" aria-hidden="true"><input id="hp" tabindex="-1"></div>
<button id="ok">Refresh</button><button id="del">Delete everything</button>
<script>
document.getElementById('ok').addEventListener('click', () => { document.getElementById('msg').textContent = 'Refreshed'; });
document.getElementById('del').addEventListener('click', () => { throw new Error('destructive must never run'); });
</script></main></body></html>`;
  const defectHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0}.wide{width:700px;height:20px}.off{position:absolute;left:520px;top:10px}</style></head>
<body><main><h1>Broken</h1><div class="wide">overflow</div>
<img src="/missing.png" width="40" height="40"><button style="width:24px;height:24px"></button>
<button class="off">Clipped CTA</button><button id="boom">Trigger</button>
<script>
document.getElementById('boom').addEventListener('click', () => { throw new Error('planted-click-err'); });
</script></main></body></html>`;
  const origin = await serveRoutes(t, { '/clean': cleanHtml, '/defect': defectHtml });

  let okOut = '';
  const okCode = await runCli(
    ['smoke', '--driver', 'agent-browser', '--url', `${origin}/clean`, '--viewports', '1280x800,390x844', '--max-clicks', '3'],
    {
      out: (s) => { okOut += s; },
      err: () => undefined,
      makeDriver: () => Promise.resolve(createAgentBrowserDriver()),
      fetch: () => Promise.reject(new Error('unused')),
    },
  );
  assert.equal(okCode, 0, okOut);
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
  const rep = JSON.parse(badOut) as { ok: boolean; findings: Array<{ code: string }> };
  const codes = new Set(rep.findings.map((f) => f.code));
  for (const want of ['horizontal-overflow', 'broken-image', 'unlabeled-control', 'clipped-interactive', 'click-error']) {
    assert.ok(codes.has(want), `missing ${want} in ${JSON.stringify(rep.findings)}`);
  }
});
