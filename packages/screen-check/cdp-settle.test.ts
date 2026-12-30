// The settle script run for real against a small fake page, and the driver that sends it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { CdpPage } from '../ui-verify/index.ts';
import { BUILD_SETTLE_SCRIPT, buildSettleScript, cdpSettleDriver, FREEZE_CSS } from './cdp-settle.ts';
import { settlePage, type SettleDriver } from './settle.ts';

/** A page whose DOM changes on the first `busyFrames` frames. */
function fakeWindow(busyFrames: number): { readonly context: Record<string, unknown>; readonly sheets: () => readonly { css: string }[] } {
  let frame = 0, changed = (): void => {};
  const document = { documentElement: {}, adoptedStyleSheets: new Array<{ css: string }>(), fonts: { ready: Promise.resolve() } };
  const context = {
    document,
    CSSStyleSheet: class { css = ''; replaceSync(css: string): void { this.css = css; } },
    MutationObserver: class {
      constructor(seen: (records: readonly unknown[]) => void) { changed = () => { seen([{}]); }; }
      observe(): void { /* the frames below report */ }
      disconnect(): void { changed = () => {}; }
    },
    requestAnimationFrame: (tick: () => void) => { setImmediate(() => { if (frame++ < busyFrames) changed(); tick(); }); },
  };
  return { context, sheets: () => document.adoptedStyleSheets };
}

test('the script freezes motion once and waits for the DOM to go quiet', async () => {
  const page = fakeWindow(3);
  const first: unknown = await runInNewContext(BUILD_SETTLE_SCRIPT, page.context);
  assert.deepEqual({ ...Object(first) }, { quiet: true, framesObserved: 5, mutationsObserved: 3 });
  await runInNewContext(BUILD_SETTLE_SCRIPT, page.context);
  assert.deepEqual(Array.from(page.sheets(), (s) => s.css), [FREEZE_CSS]);
});

test('a DOM that never rests is reported, not waited for', async () => {
  const seen: unknown = await runInNewContext(buildSettleScript(2, 10), fakeWindow(1000).context);
  assert.deepEqual({ ...Object(seen) }, { quiet: false, framesObserved: 10, mutationsObserved: 10 });
});

async function driverFor(shots: readonly string[], evaluate: (expression: string) => Record<string, unknown>): Promise<SettleDriver> {
  let shot = 0;
  const page: CdpPage = Object.assign(Object.create(null), {
    on: () => () => {},
    send: (method: string, params: Readonly<Record<string, unknown>> = {}) => {
      if (method === 'Runtime.evaluate') return Promise.resolve(evaluate(String(params['expression'])));
      if (method !== 'Page.captureScreenshot') return Promise.resolve({});
      const picture = shots[Math.min(shot++, shots.length - 1)] ?? '';
      return Promise.resolve({ data: Buffer.from(picture).toString('base64') });
    },
  });
  return { ...await cdpSettleDriver(page), waitForNetworkIdle: () => Promise.resolve() };
}
const quiet = (): Record<string, unknown> => ({ result: { value: { quiet: true, framesObserved: 2, mutationsObserved: 0 } } });

test('it resolves on two identical pictures in a row, and refuses a page that keeps changing', async () => {
  const sent: string[] = [];
  const settled = await settlePage(await driverFor(['loading', 'ready', 'ready'], (e) => { sent.push(e); return quiet(); }));
  assert.ok(settled.ok);
  assert.equal(settled.rounds, 2);
  assert.equal(String(settled.png), 'ready');
  assert.ok(sent.length > 0 && sent.every((e) => e === BUILD_SETTLE_SCRIPT));

  const moving = await settlePage(await driverFor(['a', 'b', 'c', 'd'], quiet), { maxRounds: 3 });
  assert.equal(moving.ok ? 'settled' : moving.code, 'UNSTABLE_RENDER');
});

test('a script that threw in the page is a failure, never a quiet page', async () => {
  const driver = await driverFor(['x'], () => ({ result: {}, exceptionDetails: { text: 'Uncaught' } }));
  const { signal } = new AbortController();
  await assert.rejects(driver.waitForQuietFrames({ quietFrames: 2, maxFrames: 10, signal }), /settle script failed/);
});

test('only a finished file skips the half second of network quiet', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  /** How long the driver waited, on a page made of `source` that asked for `urls`. */
  const waited = async (source: string, ...urls: readonly string[]): Promise<number> => {
    const heard = new Map<string, (params: Readonly<Record<string, unknown>>) => void>();
    const tell = (event: string, params: Readonly<Record<string, unknown>>): void => { heard.get(event)?.(params); };
    const page: CdpPage = Object.assign(Object.create(null), {
      on: (event: string, fn: (params: Readonly<Record<string, unknown>>) => void) => { heard.set(event, fn); return () => {}; },
      send: (method: string) => Promise.resolve(method === 'Network.getResponseBody' ? { body: source } : {}),
      wait: (ms: number) => { t.mock.timers.tick(ms); return Promise.resolve(); },
    });
    const driver = await cdpSettleDriver(page);
    for (const [i, url] of urls.entries()) {
      tell('Network.requestWillBeSent', { requestId: String(i), type: 'Document', request: { url } });
      tell('Network.loadingFinished', { requestId: String(i) });
    }
    const start = Date.now();
    await driver.waitForNetworkIdle(new AbortController().signal);
    return Date.now() - start;
  };
  const file = 'file:///tmp/index.html', plain = '<main style="color:#111"><p>Orders</p><a href="/x">More</a></main>';
  assert.equal(await waited(plain, file), 0);
  assert.equal(await waited(plain, 'http://127.0.0.1/'), 500, 'a served page');
  assert.equal(await waited(plain, file, 'file:///tmp/a.css'), 500, 'a page that asked for more');
  assert.equal(await waited('', file), 500, 'a source that could not be read');
  for (const mark of ['<SCRIPT>x()</SCRIPT>', '<body onload="x()">', '<img/onerror=x()>', '<iframe srcdoc="x">', '<object data="x">',
    '<svg><animate dur="1s">', '<svg><set to="x">',
    '<svg><animateTransform>', '<video autoplay>', '<meta http-equiv="refresh" content="0">',
    '<img src="a.png">', '<img srcset="a.png 2x">', '<link rel="stylesheet">',
    '<p style="background:url(a.png)">', '<style>@import "a.css"</style>', '<marquee>x</marquee>', '<!ENTITY s "x">', '<?xml version="1.0"?>']) {
    assert.equal(await waited(plain + mark, file), 500, mark);
  }
});
