import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { main as runPressMain } from '../bin/run-press.ts';
import { comparePress, pressAll } from './index.ts';

function htmlDoc(title: string, body: string, style = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <title>${title}</title>
  <style>
    body { font-family: sans-serif; margin: 24px; background: #ffffff; color: #111111; }
    button { padding: 8px 14px; margin: 6px; font-size: 14px; cursor: pointer; }
    .modal { position: fixed; inset: 20% 25%; background: #f8fafc; border: 2px solid #0f172a; padding: 20px; z-index: 10; }
    .hidden { display: none; }
    ${style}
  </style>
</head>
<body>
${body}
</body>
</html>`;
}

function cleanPage(variant: 'base' | 'changed'): string {
  const accent = variant === 'base' ? '#1d4ed8' : '#b91c1c';
  const heading = variant === 'base' ? 'Sample Clean App' : 'Sample Changed App';
  return htmlDoc(
    heading,
    `
    <h1>${heading}</h1>
    <p id="status">Count: 0</p>
    <button id="inc" style="background:${accent};color:#ffffff;border:none;border-radius:6px;">Increment</button>
    <button id="open-info">Open info</button>
    <button id="sign-out">Sign out</button>

    <div id="info-dialog" role="dialog" aria-modal="true" aria-label="Info Modal" class="modal hidden">
      <h2>Info</h2>
      <p id="info-text">Summary ready.</p>
      <button id="more-details">Show details</button>
      <button id="close-info">Close</button>
    </div>

    <script>
      let count = 0;
      document.getElementById('inc').addEventListener('click', () => {
        count += 1;
        document.getElementById('status').textContent = 'Count: ' + count;
      });
      const dlg = document.getElementById('info-dialog');
      document.getElementById('open-info').addEventListener('click', () => {
        dlg.classList.remove('hidden');
      });
      document.getElementById('more-details').addEventListener('click', () => {
        document.getElementById('info-text').textContent = 'Expanded details shown.';
      });
      document.getElementById('close-info').addEventListener('click', () => {
        dlg.classList.add('hidden');
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') dlg.classList.add('hidden');
      });
      document.getElementById('sign-out').addEventListener('click', () => {
        throw new Error('blocked button should never have been pressed');
      });
    </script>
    `,
  );
}

function plantedFaultsPage(): string {
  return htmlDoc(
    'Planted Faults Sample',
    `
    <h1>Planted Faults Sample</h1>
    <p id="banner">Ready to test planted faults.</p>
    <button id="boom">Explode</button>
    <button id="noop">Dead button</button>
    <button id="sticky">Sticky popup</button>
    <button id="drawer">Open drawer</button>
    <button id="clip">Clip text</button>
    <button id="wipe">Wipe screen</button>

    <div id="sticky-modal" role="dialog" aria-modal="true" aria-label="Sticky Modal" class="modal hidden">
      <h2>Cannot Close Me</h2>
      <p>Escape and the close button are both broken.</p>
      <button id="broken-close">Close</button>
    </div>

    <div id="drawer-panel" class="hidden">
      <h2>Drawer Level 1</h2>
      <button id="deep-fault">Deep fault</button>
    </div>

    <div id="clip-box"></div>

    <script>
      document.getElementById('boom').addEventListener('click', () => {
        setTimeout(() => { throw new Error('planted uncaught boom'); }, 0);
      });
      // Dead button deliberately has no effect.
      document.getElementById('sticky').addEventListener('click', () => {
        document.getElementById('sticky-modal').classList.remove('hidden');
      });
      // Broken close deliberately does nothing.
      document.getElementById('drawer').addEventListener('click', () => {
        document.getElementById('drawer-panel').classList.remove('hidden');
      });
      document.getElementById('deep-fault').addEventListener('click', () => {
        document.getElementById('banner').textContent = 'Triggered deep fault';
        console.error('deep planted console error');
        void fetch('/api/broken');
      });
      document.getElementById('clip').addEventListener('click', () => {
        const box = document.getElementById('clip-box');
        box.innerHTML = '<p style="width:45px;overflow:hidden;white-space:nowrap;">This long sentence is intentionally clipped off horizontally</p>';
      });
      document.getElementById('wipe').addEventListener('click', () => {
        document.body.innerHTML = '';
      });
    </script>
    `,
  );
}

async function startSampleApp(): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url === '/clean' || url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(cleanPage('base'));
      return;
    }
    if (url === '/clean-changed') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(cleanPage('changed'));
      return;
    }
    if (url === '/planted') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(plantedFaultsPage());
      return;
    }
    if (url === '/api/broken') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'planted server error' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('expected TCP address');
  return {
    origin: `http://127.0.0.1:${String(addr.port)}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => { if (err) reject(err); else resolve(); });
    }),
  };
}

test('browser: clean page passes with 0 faults, skips blocked Sign out, and reports exact coverage', async (t) => {
  const app = await startSampleApp();
  t.after(() => app.close());

  const report = await pressAll({
    url: app.origin,
    pages: [{ name: 'clean', path: '/clean' }],
    viewports: [{ name: 'desktop', width: 1280, height: 800 }],
    limits: { depth: 3, perPage: 20 },
  });

  assert.equal(report.ok, true, `expected clean page to pass, got faults: ${JSON.stringify(report.faults)}`);
  assert.equal(report.measuredPages, 1);
  assert.equal(report.totalFaults, 0);
  const page = report.pages[0];
  assert.ok(page !== undefined);
  assert.ok(page.pressedCount >= 3, `expected >= 3 presses (Increment, Open info, Show details/Close), got ${String(page.pressedCount)}`);
  assert.ok(
    page.omitted.some((o) => o.target.name === 'Sign out' && o.reason === 'skipped:blocked'),
    'expected Sign out to be named in omitted as skipped:blocked',
  );
  t.diagnostic(
    `clean page: pressed=${String(page.pressedCount)}/${String(page.foundCount)} `
      + `omitted=${String(page.omittedCount)} durationMs=${String(page.durationMs)}`,
  );
});

test('browser: planted faults are all detected with exact press paths (including 2 presses deep)', async (t) => {
  const app = await startSampleApp();
  t.after(() => app.close());

  const report = await pressAll({
    url: app.origin,
    pages: [{ name: 'planted', path: '/planted' }],
    viewports: [{ name: 'desktop', width: 1280, height: 800 }],
    limits: { depth: 3, perPage: 30 },
  });

  assert.equal(report.ok, false);
  const findFault = (code: string, pathNames: readonly string[]) =>
    report.faults.find((f) => f.code === code && JSON.stringify(f.path.map((p) => p.name)) === JSON.stringify(pathNames));

  const expected: readonly (readonly [string, readonly string[]])[] = [
    ['uncaught-error', ['Explode']],
    ['noop-press', ['Dead button']],
    ['unclosable-popup', ['Sticky popup']],
    ['console-error', ['Open drawer', 'Deep fault']],
    ['failed-request', ['Open drawer', 'Deep fault']],
    ['cutoff', ['Clip text']],
    ['blank-page', ['Wipe screen']],
  ];
  const matched: string[] = [];
  for (const [code, pathNames] of expected) {
    const hit = findFault(code, pathNames);
    assert.ok(hit !== undefined, `missing ${code} on ${pathNames.join(' > ')}; faults=${JSON.stringify(report.faults)}`);
    matched.push(`${hit.code}@${hit.step}`);
  }
  const pageDur = report.pages[0]?.durationMs ?? report.durationMs;
  t.diagnostic(`planted faults caught: ${String(matched.length)}/${String(expected.length)} in ${String(pageDur)}ms (${matched.join(', ')})`);
});

test('browser: comparePress compares two builds using pixel-diff.ts and catches word+visual drift', async (t) => {
  const app = await startSampleApp();
  t.after(() => app.close());

  const same = await comparePress({
    baselineUrl: app.origin,
    candidateUrl: app.origin,
    pages: [{ name: 'clean', path: '/clean' }],
    viewports: [{ name: 'desktop', width: 800, height: 600 }],
    limits: { depth: 2, perPage: 6 },
  });
  assert.equal(same.ok, true, `expected identical builds to match, got diffs=${JSON.stringify(same.diffs)}`);
  assert.ok(same.sameCount >= 3);

  // Serve candidate app where `/clean` renders the changed build.
  const candServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(cleanPage(req.url === '/clean' ? 'changed' : 'base'));
  });
  await new Promise<void>((resolve) => { candServer.listen(0, '127.0.0.1', () => { resolve(); }); });
  t.after(() => new Promise<void>((resolve, reject) => { candServer.close((err) => { if (err) reject(err); else resolve(); }); }));
  const candAddr = candServer.address();
  if (candAddr === null || typeof candAddr === 'string') throw new Error('expected TCP address');
  const candOrigin = `http://127.0.0.1:${String(candAddr.port)}`;

  const diff = await comparePress({
    baselineUrl: app.origin,
    candidateUrl: candOrigin,
    pages: [{ name: 'clean', path: '/clean' }],
    viewports: [{ name: 'desktop', width: 800, height: 600 }],
    limits: { depth: 1, perPage: 3 },
  });
  assert.equal(diff.ok, false);
  assert.ok(diff.differentCount >= 1);
  const firstDiff = diff.diffs[0];
  assert.ok(firstDiff !== undefined);
  assert.ok(firstDiff.differs.includes('words'));
  assert.ok(firstDiff.differs.some((d) => d.startsWith('picture (')));
  assert.ok((firstDiff.pixelDiff?.perceptualMismatched ?? 0) > 0);
});

test('browser: run-press CLI writes --json report for clean (exit 0) and planted (exit 1)', async (t) => {
  const app = await startSampleApp();
  const dir = mkdtempSync(join(tmpdir(), 'press-cli-e2e-'));
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } };

  const cleanJson = join(dir, 'clean.json');
  const cleanCode = await runPressMain(['--url', app.origin, '--pages', '/clean', '--json', cleanJson], io);
  assert.equal(cleanCode, 0, `expected exit 0, stderr=${err.join('')}`);
  const cleanReport = parseJson(readFileSync(cleanJson, 'utf8'));
  assert.ok(isRecord(cleanReport));
  assert.equal(cleanReport['ok'], true);
  assert.equal(cleanReport['measuredPages'], 1);

  const plantedJson = join(dir, 'planted.json');
  const plantedCode = await runPressMain(['--url', app.origin, '--pages', '/planted', '--json', plantedJson], io);
  assert.equal(plantedCode, 1);
  const plantedReport = parseJson(readFileSync(plantedJson, 'utf8'));
  assert.ok(isRecord(plantedReport));
  assert.equal(plantedReport['ok'], false);
  assert.ok(Number(plantedReport['totalFaults']) >= 7);
});
