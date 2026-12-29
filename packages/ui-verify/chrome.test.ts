import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isRecord } from '../contract/contract.api.ts';
import { findChrome, openChrome, type Page, type PageRequest } from './chrome.ts';

const PRETEND = join(import.meta.dirname, 'fixtures/pretend-chrome.mjs');
const SIZE = { width: 390, height: 844 };

async function page(t: TestContext): Promise<Page> {
  const browser = await openChrome(PRETEND, 1500);
  t.after(() => browser.close());
  return browser.newPage(SIZE);
}
const told = async (p: Page, method: string): Promise<unknown[]> => {
  const all = await p.read('told');
  assert.ok(Array.isArray(all));
  return all.filter((x: unknown): x is [string, unknown] => Array.isArray(x) && x[0] === method).map((x) => x[1]);
};

test('a page opens at the size of a phone, in a visitor of its own that is thrown away', async (t) => {
  const browser = await openChrome(PRETEND, 1500);
  t.after(() => browser.close());
  const first = await browser.newPage(SIZE);
  assert.equal(await first.open('http://shop.test/early', 5000), null, 'the news that it opened may come before the answer');
  assert.deepEqual(await told(first, 'Target.createTarget'), [{ url: 'about:blank', browserContextId: 'visitor' }]);
  assert.deepEqual(await told(first, 'Target.attachToTarget'), [{ targetId: 'tab', flatten: true }]);
  assert.deepEqual(await told(first, 'Emulation.setDeviceMetricsOverride'), [{ ...SIZE, deviceScaleFactor: 1, mobile: false }]);
  assert.deepEqual(await told(first, 'Page.setLifecycleEventsEnabled'), [{ enabled: true }]);
  const [workers] = await told(first, 'Page.addScriptToEvaluateOnNewDocument');
  assert.match(String(isRecord(workers) && workers['source']), /serviceWorker\.register/);
  const second = await browser.newPage(SIZE);
  await first.close();
  assert.deepEqual(await told(second, 'Target.disposeBrowserContext'), [{ browserContextId: 'visitor' }]);
});

test('it starts hidden, on a pipe, with an empty profile, and keeps every frame where its requests are seen', async (t) => {
  const flags = await (await page(t)).read('flags');
  assert.ok(Array.isArray(flags));
  for (const f of ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking', '--disable-site-isolation-trials']) {
    assert.ok(flags.includes(f), f);
  }
  assert.match(String(flags.at(-1)), /^--user-data-dir=.*bedrock-ui-chrome-\w+$/);
});

test('every request is asked about, and a refused one fails as a lost network does', async (t) => {
  const p = await page(t);
  assert.equal(await p.open('http://shop.test/list', 5000), null, 'with nobody guarding, everything goes through');
  assert.equal((await told(p, 'Fetch.continueRequest')).length, 2);
  const asked: PageRequest[] = [];
  await p.guard((r) => { asked.push(r); return r.method === 'GET'; });
  assert.equal(await p.open('http://shop.test/list', 5000), null);
  assert.deepEqual(asked, [{ url: 'http://shop.test/list', method: 'GET', kind: 'document' }, { url: 'http://shop.test/data', method: 'POST', kind: 'xhr' }]);
  assert.deepEqual(await told(p, 'Fetch.enable'), [{ patterns: [{ urlPattern: '*' }] }]);
  assert.deepEqual((await told(p, 'Fetch.continueRequest')).slice(2), [{ requestId: 'r1' }]);
  assert.deepEqual(await told(p, 'Fetch.failRequest'), [{ requestId: 'r2', errorReason: 'ConnectionFailed' }]);
});

test('a page that does not open says why; a dialog does not hold it up', async (t) => {
  const p = await page(t);
  assert.equal(await p.open('http://shop.test/gone', 5000), 'net::ERR_NAME_NOT_RESOLVED');
  assert.equal(await p.open('http://shop.test/slow', 50), 'not open after 50 ms');
  assert.equal(await p.open('http://shop.test/dialog', 5000), null);
  assert.deepEqual(await told(p, 'Page.handleJavaScriptDialog'), [{ accept: false }]);
});

test('reading: whole letters, nothing while the page moves on, and an error when it cannot be read', async (t) => {
  const p = await page(t);
  assert.equal(await p.read('words'), 'Bánh mì, phở, chè: hết hàng, xin chờ một chút, tiếp tục');
  assert.deepEqual(await told(p, 'Runtime.evaluate'), ['words', 'told'].map((expression) => ({ expression, returnByValue: true })));
  const start = performance.now();
  await p.wait(60);
  assert.ok(performance.now() - start > 55);
  assert.equal(await p.read('error:Cannot find default execution context'), undefined);
  assert.equal(await p.read('error:Inspected target navigated or closed'), undefined);
  await assert.rejects(p.read('error:Internal error'), /^Error: Internal error$/);
  await assert.rejects(p.read('throws'), /could not be read: Uncaught/);
});

test('a Chrome that dies, is not there or never answers is an error, and leaves nothing behind', async (t) => {
  const usual = tmpdir();
  const scratch = mkdtempSync(join(tmpdir(), 'chrome-scratch-'));
  t.after(() => { rmSync(scratch, { recursive: true, force: true }); process.env['TMPDIR'] = usual; delete process.env['PRETEND_CHROME']; });
  process.env['TMPDIR'] = scratch;
  process.env['PRETEND_CHROME'] = 'dies';
  await assert.rejects(openChrome(PRETEND), /Chrome stopped \(3\): no display to draw on/);
  process.env['PRETEND_CHROME'] = 'silent';
  await assert.rejects(openChrome(PRETEND, 300), /did not answer Browser\.getVersion in 300 ms/);
  await assert.rejects(openChrome(join(scratch, 'no-such-chrome')), /Chrome (?:did not start|does not listen)/);
  assert.deepEqual(readdirSync(scratch), []);
});

test('after it is closed, a question is refused at once', async () => {
  const browser = await openChrome(PRETEND, 1500);
  const p = await browser.newPage(SIZE);
  await browser.close();
  await assert.rejects(p.read('words'), /Chrome stopped \(killed\)/);
});

test('findChrome: the one that is named, an installed one, then the newest that is kept', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'chrome-home-'));
  t.after(() => { rmSync(home, { recursive: true, force: true }); });
  const kept = join(home, '.t3/tools/chrome-headless-shell/some-cpu');
  assert.throws(() => findChrome({}, home, () => false), /name one in BEDROCK_CHROMIUM/);
  for (const v of ['99.0', '158.0', '157.9']) mkdirSync(join(kept, v), { recursive: true });
  assert.equal(findChrome({}, home, (p) => p.startsWith(home)), join(kept, '158.0/chrome-headless-shell'));
  const places = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  for (const place of places) assert.equal(findChrome({}, home, (p) => p.startsWith(home) || p === place), place);
  assert.equal(findChrome({ BEDROCK_CHROMIUM: '/opt/mine' }, home, () => false), '/opt/mine');
});
