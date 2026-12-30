import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { main as runPressMain } from '../bin/run-press.ts';
import { ChromePoolDaemon, createChromiumCdpDriver } from '../../testloop/chrome-pool.api.ts';
import type { Browser } from '../chrome.ts';
import { PRESS_FLAGS } from './clock.ts';
import { comparePress, pressAll, type ComparePressOptions, type PressAllOptions } from './index.ts';

/** One warm Chrome for every direct press here: each visitor gets a browser context (cookies, storage, sockets) of its own, so tests share a
 *  process and nothing else. The command's test opens its own, as a user's run does. Started by the first test that asks. */
const pool = new ChromePoolDaemon({ driver: createChromiumCdpDriver(), maxActiveContexts: 32, launchOptions: { extraFlags: PRESS_FLAGS } });
const openBrowser = (): Promise<Browser> => Promise.resolve(pool.asBrowser());
after(() => pool.close());
const press = (opts: PressAllOptions): ReturnType<typeof pressAll> => pressAll({ ...opts, openBrowser });
const compare = (opts: ComparePressOptions): ReturnType<typeof comparePress> => comparePress({ ...opts, openBrowser });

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

/** Serve fixed HTML routes on loopback; anything else is a 404. */
async function serveRoutes(routes: Readonly<Record<string, string>>): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const body = routes[req.url ?? '/'];
    if (body === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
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

// A press mostly waits for its page to settle, so several share the machine; the bound keeps a small one responsive.
describe('press in a real browser', { concurrency: 6 }, () => {
// The longest one goes first, so that nothing waits for it at the end.
test('browser: pages that each hold a live connection can all be opened and pressed in one tab', async (t) => {
  const server = createServer((req, res) => {
    const live = req.url === '/live';
    res.writeHead(200, { 'content-type': live ? 'text/event-stream' : 'text/html; charset=utf-8', 'cache-control': live ? 'no-cache' : 'max-age=0' });
    if (live) { res.write('data: on\n\n'); return; }
    const count = `<p id="n">0</p><button onclick="document.getElementById('n').textContent='1'">Count</button>`;
    res.end(htmlDoc('Live', `<h1>Live ${req.url ?? ''}</h1>${count}<script>new EventSource('/live');</script>`));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve(); }); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('expected TCP address');
  const pages = Array.from({ length: 9 }, (_, i) => `/p${String(i)}`);

  const url = `http://127.0.0.1:${String(addr.port)}`;
  const [report, both] = await Promise.all([
    press({ url, pages, limits: { depth: 1 }, time: { controlMs: 15_000, runMs: 120_000 } }),
    // The comparison presses two builds, so it holds to the same limit.
    compare({ baselineUrl: url, candidateUrl: url, pages, limits: { depth: 1 } }),
  ]);
  assert.deepEqual(report.faults, []);
  assert.equal(report.pages.reduce((n, p) => n + p.pressedCount, 0), pages.length);
  assert.equal(both.ok, true, JSON.stringify(both).slice(0, 600));
});

test('browser: clean page passes with 0 faults, skips blocked Sign out, and reports exact coverage', async (t) => {
  const app = await startSampleApp();
  t.after(() => app.close());

  const report = await press({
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

  const report = await press({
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

  const [same, diff] = await Promise.all([
    compare({
      baselineUrl: app.origin,
      candidateUrl: app.origin,
      pages: [{ name: 'clean', path: '/clean' }],
      viewports: [{ name: 'desktop', width: 800, height: 600 }],
      limits: { depth: 2, perPage: 6 },
    }),
    compare({
      baselineUrl: app.origin,
      candidateUrl: candOrigin,
      pages: [{ name: 'clean', path: '/clean' }],
      viewports: [{ name: 'desktop', width: 800, height: 600 }],
      limits: { depth: 1, perPage: 3 },
    }),
  ]);
  assert.equal(same.ok, true, `expected identical builds to match, got diffs=${JSON.stringify(same.diffs)}`);
  assert.ok(same.sameCount >= 3);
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

  const cleanJson = join(dir, 'clean.json'), plantedJson = join(dir, 'planted.json');
  const [cleanCode, plantedCode, pooled] = await Promise.all([
    runPressMain(['--url', app.origin, '--pages', '/clean', '--json', cleanJson], io),
    runPressMain(['--url', app.origin, '--pages', '/planted', '--json', plantedJson], io),
    press({ url: app.origin, pages: ['/planted'] }),
  ]);
  assert.equal(cleanCode, 0, `expected exit 0, stderr=${err.join('')}`);
  const cleanReport = parseJson(readFileSync(cleanJson, 'utf8'));
  assert.ok(isRecord(cleanReport));
  assert.equal(cleanReport['ok'], true);
  assert.equal(cleanReport['measuredPages'], 1);

  assert.equal(plantedCode, 1);
  const plantedReport = parseJson(readFileSync(plantedJson, 'utf8'));
  assert.ok(isRecord(plantedReport));
  assert.equal(plantedReport['ok'], false);
  assert.ok(Number(plantedReport['totalFaults']) >= 7);
  // The shared warm browser finds what the command finds in a browser of its own: no more, no less.
  const named = (faults: unknown): string[] => (Array.isArray(faults) ? faults : [])
    .map((f: unknown) => (isRecord(f) ? `${String(f['code'])} ${String(f['viewport'])} ${String(f['step'])}` : '')).toSorted();
  assert.deepEqual(named(pooled.faults), named(plantedReport['faults']));
  assert.equal(named(pooled.faults).length, pooled.totalFaults);
});

const pressPath = (report: Awaited<ReturnType<typeof pressAll>>, code: string, last: string): boolean =>
  report.faults.some((f) => f.code === code && f.path.at(-1)?.name === last);

test('browser: a submit button that stays disabled until every field is filled is still pressed', async (t) => {
  const app = await serveRoutes({
    '/form': htmlDoc('Form Gate', `
      <h1>Form Gate</h1>
      <label>Full name <input id="full-name" required /></label>
      <label>Work email <input id="work-email" type="email" required /></label>
      <button id="send" disabled>Send request</button>
      <script>
        const fields = [document.getElementById('full-name'), document.getElementById('work-email')];
        const send = document.getElementById('send');
        const sync = () => { send.disabled = !fields.every((f) => f.value.trim() !== ''); };
        for (const f of fields) f.addEventListener('input', sync);
        send.addEventListener('click', () => { throw new Error('planted submit failure'); });
      </script>`),
  });
  t.after(() => app.close());

  const report = await press({ url: app.origin, pages: ['/form'], limits: { depth: 3, perPage: 20 } });
  assert.ok(pressPath(report, 'uncaught-error', 'Send request'), `the gated Send request button was never pressed; faults=${JSON.stringify(report.faults)}`);
  assert.equal(report.ok, false);
});

test('browser: buttons inside shadow DOM and a same-origin iframe are found and pressed', async (t) => {
  const app = await serveRoutes({
    '/widgets': htmlDoc('Widgets', `
      <h1>Widgets</h1>
      <p>Two panels below hold their own buttons.</p>
      <save-panel></save-panel>
      <iframe title="Embedded editor" src="/frame" style="width:420px;height:160px;border:1px solid #333333"></iframe>
      <script>
        customElements.define('save-panel', class extends HTMLElement {
          connectedCallback() {
            const root = this.attachShadow({ mode: 'open' });
            root.innerHTML = '<button>Shadow save</button>';
            root.querySelector('button').addEventListener('click', () => { throw new Error('planted shadow failure'); });
          }
        });
      </script>`),
    '/frame': htmlDoc('Frame', `
      <button id="frame-save">Frame save</button>
      <script>
        document.getElementById('frame-save').addEventListener('click', () => { void fetch('/missing-endpoint'); });
      </script>`),
  });
  t.after(() => app.close());

  const report = await press({ url: app.origin, pages: ['/widgets'], limits: { depth: 2, perPage: 20 } });
  assert.ok(pressPath(report, 'uncaught-error', 'Shadow save'), `shadow DOM button was never pressed; report=${JSON.stringify(report.pages)}`);
  assert.ok(pressPath(report, 'failed-request', 'Frame save'), `iframe button was never pressed; report=${JSON.stringify(report.pages)}`);
  assert.equal(report.ok, false);
});

test('browser: a fixed bar covering a button does not take the press in its place', async (t) => {
  const app = await serveRoutes({
    '/covered': htmlDoc('Covered', `
      <h1>Long Form</h1>
      <div style="height:1400px">Scroll down to save.</div>
      <button id="save">Save draft</button>
      <div style="height:700px"></div>
      <div id="bar" style="position:fixed;left:0;right:0;bottom:0;height:140px;background:#e2e8f0;z-index:5">Chat with us <span id="opens">0</span></div>
      <script>
        document.getElementById('bar').addEventListener('click', () => {
          const n = document.getElementById('opens');
          n.textContent = String(Number(n.textContent) + 1);
        });
        document.getElementById('save').addEventListener('click', () => { throw new Error('planted save failure'); });
      </script>`),
  });
  t.after(() => app.close());

  const report = await press({ url: app.origin, pages: ['/covered'], limits: { depth: 2, perPage: 10 } });
  assert.ok(pressPath(report, 'uncaught-error', 'Save draft'), `the click landed on the bar, not Save draft; faults=${JSON.stringify(report.faults)}`);
  assert.equal(report.ok, false);
});

test('browser: a press that fails 1.5 s later is still caught', async (t) => {
  const app = await serveRoutes({
    '/late': htmlDoc('Late', `
      <h1>Late Failure</h1>
      <p id="state">Idle</p>
      <button id="save">Save later</button>
      <script>
        document.getElementById('save').addEventListener('click', () => {
          document.getElementById('state').textContent = 'Saving';
          setTimeout(() => { throw new Error('planted late failure'); }, 1500);
        });
      </script>`),
  });
  t.after(() => app.close());

  const report = await press({ url: app.origin, pages: ['/late'], limits: { depth: 2, perPage: 10 } });
  assert.ok(pressPath(report, 'uncaught-error', 'Save later'), `the late failure was missed; faults=${JSON.stringify(report.faults)}`);
  assert.equal(report.ok, false);
});

test('browser: the chosen half of a two-way switch is not a dead button, and a lone pressed one that does nothing is', async (t) => {
  const app = await serveRoutes({
    '/switch': htmlDoc('Switch', `
      <h1>Calls</h1>
      <div role="group">
        <button aria-pressed="true">Mine</button><button aria-pressed="false" onclick="document.getElementById('who').textContent='all'">Everybody</button>
      </div>
      <p id="who">mine</p>
      <section><button aria-pressed="true">Stuck</button></section>`),
  });
  t.after(() => app.close());

  const report = await press({ url: app.origin, pages: ['/switch'], limits: { depth: 1 } });
  assert.deepEqual(report.faults.map((f) => [f.code, f.path.at(-1)?.name]), [['noop-press', 'Stuck']]);
});

test('browser: type into an already focused editable combobox and still name an inert one', async (t) => {
  const app = await serveRoutes({
    '/fields': htmlDoc('Fields', `
      <input autofocus role="combobox" aria-label="Find" oninput="document.title = this.value">
      <button role="combobox" aria-label="Stuck">Choose</button>`),
  });
  t.after(() => app.close());
  const report = await press({ url: app.origin, pages: ['/fields'], limits: { depth: 1 } });
  assert.deepEqual(report.faults.map((f) => [f.code, f.path.at(-1)?.name]), [['noop-press', 'Stuck']]);
  assert.ok(report.pages[0]?.controls?.some((c) => c.pressed && c.key.endsWith('combobox Find')));
});

test('browser: cropped decoration is quiet but a switch with clipped words is named', async (t) => {
  const app = await serveRoutes({
    '/art': htmlDoc('Art', `
      <button role="switch" aria-label="Pattern" onclick="this.setAttribute('aria-checked','true')"><i aria-hidden="true"></i></button>
      <button role="switch" aria-label="Label" onclick="this.setAttribute('aria-checked','true')"><i aria-hidden="true"></i>Words that cannot fit</button>`,
    'button { padding: 0; width: 72px; height: 32px; overflow: hidden; white-space: nowrap; } i { display: block; width: 100px; height: 60px; }'),
  });
  t.after(() => app.close());
  const report = await press({ url: app.origin, pages: ['/art'], limits: { depth: 1 } });
  assert.deepEqual(report.faults.map((f) => f.code), ['cutoff']);
  assert.match(report.faults[0]?.detail ?? '', /Label.*clipped/);
});

test('browser: controls added on reload belong to the page. A fixed cover still prevents a press', async (t) => {
  const app = await serveRoutes({
    '/board': htmlDoc('Board', `
      <button onclick="document.cookie='made=1'; this.dataset.made=1">Make</button>
      <button onclick="document.querySelector('dialog').showModal()">Open</button>
      <dialog>Panel</dialog>
      <script>
        if (document.cookie.includes('made=1')) {
          document.body.insertAdjacentHTML('beforeend', '<button onclick="this.dataset.pressed=1">Added</button>' +
            '<div style="position:relative;display:inline-block"><button>Covered</button><div style="position:absolute;inset:0"></div></div>');
        }
      </script>`),
  });
  t.after(() => app.close());
  const steps: string[][] = [];
  const report = await press({ url: app.origin, pages: ['/board'], once: true, limits: { depth: 2 },
    onSeen: (s) => steps.push(s.presses.map((p) => p.name)) });
  assert.deepEqual(steps, [[], ['Make'], ['Open'], ['Added']]);
  assert.deepEqual(report.faults.map((f) => [f.code, f.step]), [['press-not-measured', 'board > button "Covered"']]);
});

test('browser: a time segment responds to a key, a read-only time field does not pretend it changed', async (t) => {
  const app = await serveRoutes({
    '/clock': htmlDoc('Clock', `
      <h1>Opening hours</h1>
      <input type="time" value="09:00" aria-label="Start">
      <input type="time" value="10:00" aria-label="End" readonly>`),
  });
  t.after(() => app.close());
  const report = await press({ url: app.origin, pages: ['/clock'], limits: { depth: 1 } });
  assert.deepEqual(report.faults.map((f) => [f.code, f.path.at(-1)?.name]), [['noop-press', 'End']]);
});

test('browser: a URL keyboard gets a website and a rejected submission is still named', async (t) => {
  const app = await serveRoutes({
    '/address': htmlDoc('Address', `
      <h1>Address</h1>
      <input inputmode="url" aria-label="Website" oninput="document.querySelector('button').disabled = !window.URL.canParse(this.value)">
      <button disabled onclick="fetch('/refused')">Read</button>`),
  });
  t.after(() => app.close());
  const report = await press({ url: app.origin, pages: ['/address'], limits: { depth: 2 } });
  assert.ok(pressPath(report, 'failed-request', 'Read'));
  assert.ok(report.faults.every((f) => f.path.at(-1)?.name === 'Read'));
});
});
