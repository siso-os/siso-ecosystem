import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ChromePoolDaemon, createChromiumCdpDriver } from '../testloop/chrome-pool.api.ts';
import { pictureOfWords, screenRules } from './bin/run-screen-rules.ts';
import { judgeScreen, newScreenFindings, type ScreenFinding, type ScreenProbe } from './index.ts';
import { compositeOverBg } from './screen-rules.ts';

/** One warm browser for the whole file. Every page is a visitor of its own in it, so the tests share a process and nothing else. */
const pool = new ChromePoolDaemon({ driver: createChromiumCdpDriver(), maxActiveContexts: 32 });
const made: string[] = [];
after(async () => {
  await pool.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

interface Ran { readonly code: number | null; readonly out: string; readonly dir: string }

function pageArgs(body: string): { readonly dir: string; readonly args: readonly string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'screen-rules-'));
  made.push(dir);
  const page = join(dir, 'index.html');
  writeFileSync(page, `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0;background:#fff">${body}`);
  return { dir, args: ['--url', pathToFileURL(page).href, '--shots', join(dir, 'shots')] };
}

async function run(body: string): Promise<Ran> {
  const { dir, args } = pageArgs(body);
  let out = '';
  const hear = (text: string): void => { out += text; };
  const code = await screenRules(args, { out: hear, err: hear, openBrowser: () => Promise.resolve(pool.asBrowser()) });
  return { code, out, dir };
}

/** The command as a user runs it: a process and a browser of its own. */
function runCommand(body: string): Promise<Ran> {
  const { dir, args } = pageArgs(body);
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(import.meta.dirname, 'bin/run-screen-rules.ts'), ...args], (_, out, err) => {
      resolve({ code: child.exitCode, out: out + err, dir });
    });
  });
}

const words = '<p style="font:20px sans-serif;color:#111">Orders for today, with enough words on the page to show something.</p>';

const baseProbe = (overrides: Partial<ScreenProbe>): ScreenProbe => ({
  clientWidth: 390,
  viewWidth: 390,
  scrollWidth: 390,
  seen: 5,
  textLength: 80,
  landmarks: ['main'],
  html: '<html><body><main></main></body></html>',
  texts: [],
  boxes: [],
  taps: [],
  broken: [],
  covered: [],
  unreadable: 0,
  ...overrides,
});

// Pages mostly wait for themselves, so several share the browser. The bound keeps a small machine responsive.
describe('screen rules in a real browser', { concurrency: 6 }, () => {
// The longest goes first, so that nothing waits for it at the end.
test('a page that never holds still is not measured, and no screenshot of it is kept', async () => {
  const r = await run(`<main>${words.repeat(3)}<p id="n"></p></main><script>const n = document.getElementById('n');
    const tick = () => { n.textContent = performance.now(); requestAnimationFrame(tick); }; tick();</script>`);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /did not hold still \(UNSTABLE_RENDER\)/);
  assert.deepEqual(readdirSync(join(r.dir, 'shots')), []);
});

test('the command and the shared browser give the same report, and its exit code is the answer', async () => {
  const body = `${words}<p id="pale" style="font:20px sans-serif;color:#bbb">Too pale to read</p>`
    + '<button id="off" style="position:absolute;left:1200px;width:300px;height:60px">Past the edge</button>';
  const [command, shared] = await Promise.all([runCommand(body), run(body)]);
  assert.equal(command.code, 1, command.out);
  assert.match(command.out, /^contrast {2}desktop .*#pale/m);
  assert.match(command.out, /^off-screen {2}desktop .*#off/m);
  assert.deepEqual({ code: shared.code, out: shared.out.replaceAll(shared.dir, '') }, { code: command.code, out: command.out.replaceAll(command.dir, '') });
});

const pale = '<p id="pale" style="font:20px sans-serif;color:#bbb">Too pale to read</p>';
test('pale words far below the fold are caught, on a long page, in a part that scrolls by itself and at the foot of the window', async () => {
  const pages = await Promise.all([
    run(`${words}<div style="height:5800px"></div>${pale}`),
    run(`<div style="height:100vh;overflow:auto">${words}<div style="height:3000px"></div>${pale}</div>`),
    run(`<div style="height:100vh;position:relative">${words}<div style="position:absolute;bottom:0">${pale}</div></div>`),
  ]);
  for (const r of pages) assert.equal(r.out.match(/^contrast {2}(?:desktop|mobile) .*#pale/gm)?.length, 2, r.out);
});

test('the picture for contrast ends at the last words, never above them, and is whole when its scale is not the probe\'s', () => {
  const at = (top: number, viewWidth = 390): ScreenProbe => baseProbe({ viewWidth,
    texts: [{ selector: 'p', fg: [0, 0, 0], large: false, at: [0, top, 100, 20.4] }, { selector: 'p', fg: [0, 0, 0], large: false, at: [0, 0, 100, 20] }] });
  const phone = { width: 390, height: 844 };
  assert.deepEqual(pictureOfWords(at(2000), phone), { width: 390, height: 2021 });
  assert.deepEqual(pictureOfWords(at(10), phone), phone);
  assert.deepEqual(pictureOfWords(at(5990), phone), { width: 390, height: 6000 });
  assert.equal(pictureOfWords(at(2000, 1500), phone), undefined);
});

test('a page that changes 400 ms after it opened is judged as it ends up, even when its script removed itself', async () => {
  const later = "setTimeout(() => { document.getElementById('late').style.width = '20px'; }, 400);";
  const pages = await Promise.all(['', 'document.currentScript.remove();'].map((first) =>
    run(`${words}<button id="late" style="width:200px;height:60px;padding:0">OK</button><script>${first}${later}</script>`)));
  for (const r of pages) assert.match(r.out, /^tap-target .*#late: 20x60px/m, r.out);
});

test('a readable page with big enough buttons passes, and keeps a screenshot per size', async () => {
  const r = await run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}<button style="width:200px;height:60px">Save</button></main>`);
  assert.equal(r.code, 0, r.out);
  assert.equal(readdirSync(join(r.dir, 'shots')).length, 2);
});

test('the background is what is painted behind the words, not only what their parents say', async () => {
  const bar = '<div style="position:absolute;left:0;top:0;width:100%;height:80px;background:#111"></div>';
  const on = (colour: string): string => `${bar}<p style="position:relative;color:${colour};font:20px sans-serif">Menu across the top</p>${words.repeat(3)}`;
  const [light, dark] = await Promise.all([run(on('#fff')), run(on('#333'))]);
  assert.doesNotMatch(light.out, /^contrast /m);
  assert.match(dark.out, /^contrast /m);
});

test('planted faults are caught', async () => {
  const r = await run(`${words}<div style="width:1500px;height:4px"></div>`
    + '<button style="width:20px;height:20px;padding:0">x</button><img src="gone.png" width="40" height="40">'
    + '<button id="under" style="width:200px;height:60px">Pay</button><div style="position:fixed;inset:0"></div>'
    + '<script>console.error("boom")</script>');
  assert.equal(r.code, 1, r.out);
  for (const rule of ['overflow', 'tap-target', 'broken-image', 'covered', 'console']) assert.match(r.out, new RegExp(`^${rule} `, 'm'), r.out);
});

test('a blank page is caught, and an empty one is not measured', async () => {
  const blank = await run('<div style="width:10px;height:10px"></div>');
  assert.match(blank.out, /^blank /m, blank.out);
  const empty = await run('');
  assert.equal(empty.code, 2, empty.out);
  assert.match(empty.out, /NOT MEASURED .*nothing was on the page/);
});

test('a known finding is excused once, until it grows', () => {
  const f: ScreenFinding = { rule: 'overflow', viewport: 'mobile', route: '/', selector: 'page', detail: '', amount: 10 };
  assert.deepEqual(newScreenFindings([f], [f]), []);
  assert.equal(newScreenFindings([f, f], [f]).length, 1);
  assert.equal(newScreenFindings([{ ...f, amount: 11 }], [f]).length, 1);
});

test('ancestor opacity is alpha-composited over background for contrast evaluation', async () => {
  assert.deepEqual(compositeOverBg([0, 0, 0], [255, 255, 255], 0.4), [153, 153, 153]);

  // Unit evaluation: alpha 0.4 pushes #111 on #fff below 4.5:1; alpha 0.9 stays above 4.5:1; alpha 0 is skipped.
  const low = judgeScreen(
    baseProbe({ texts: [{ selector: 'div > p', fg: [17, 17, 17], bg: [255, 255, 255], alpha: 0.4, large: false, at: [0, 0, 100, 20] }] }),
    { viewport: 'desktop', route: '/' },
  );
  assert.equal(low.length, 1);
  assert.equal(low[0]?.rule, 'contrast');

  const ok = judgeScreen(
    baseProbe({ texts: [{ selector: 'div > p', fg: [17, 17, 17], bg: [255, 255, 255], alpha: 0.9, large: false, at: [0, 0, 100, 20] }] }),
    { viewport: 'desktop', route: '/' },
  );
  assert.deepEqual(ok, []);

  const invisible = judgeScreen(
    baseProbe({ texts: [{ selector: 'div > p', fg: [17, 17, 17], bg: [255, 255, 255], alpha: 0, large: false, at: [0, 0, 100, 20] }] }),
    { viewport: 'desktop', route: '/' },
  );
  assert.deepEqual(invisible, []);

  // Real Chrome probe: ancestor opacity 0.4 is caught as contrast; ancestor opacity 0.9 passes; opacity 0 is skipped.
  const faded = await run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}`
    + '<div style="opacity:0.4"><p style="font:20px sans-serif;color:#111">Faded secondary copy.</p></div></main>');
  assert.equal(faded.code, 1, faded.out);
  assert.match(faded.out, /^contrast /m, faded.out);

  const subtle = await run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}`
    + '<div style="opacity:0.9"><p style="font:20px sans-serif;color:#111">Slightly faded copy.</p></div></main>');
  assert.equal(subtle.code, 0, subtle.out);
  assert.doesNotMatch(subtle.out, /^contrast /m, subtle.out);

  const hidden = await run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}`
    + '<div style="opacity:0"><p style="font:20px sans-serif;color:#111">Hidden copy.</p></div></main>');
  assert.equal(hidden.code, 0, hidden.out);
  assert.doesNotMatch(hidden.out, /^contrast /m, hidden.out);
});

test('mobile viewports catch <16px text inputs that trigger auto-zoom while 16px and desktop pass', async () => {
  // Unit evaluation: 390px mobile flags 14px input, allows 16px; 1440px desktop allows 14px.
  const mobileSmall = judgeScreen(
    baseProbe({ clientWidth: 390, viewWidth: 390, scrollWidth: 390, zoomInputs: [{ selector: '#email', fontSize: 14 }] }),
    { viewport: 'mobile', route: '/' },
  );
  assert.equal(mobileSmall.length, 1);
  assert.equal(mobileSmall[0]?.rule, 'input-zoom');
  assert.equal(mobileSmall[0]?.selector, '#email');

  const mobileOk = judgeScreen(
    baseProbe({ clientWidth: 390, viewWidth: 390, scrollWidth: 390, zoomInputs: [{ selector: '#email', fontSize: 16 }] }),
    { viewport: 'mobile', route: '/' },
  );
  assert.deepEqual(mobileOk, []);

  const desktopSmall = judgeScreen(
    baseProbe({ clientWidth: 1440, viewWidth: 1440, scrollWidth: 1440, zoomInputs: [{ selector: '#email', fontSize: 14 }] }),
    { viewport: 'desktop', route: '/' },
  );
  assert.deepEqual(desktopSmall, []);

  // Real Chrome probe: 14px input caught only on mobile, 16px input and checkbox excluded pass cleanly.
  const smallInput = await run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}`
    + '<input id="name" aria-label="Name" style="font-size:14px;width:200px;height:48px;color:#111"></main>');
  assert.equal(smallInput.code, 1, smallInput.out);
  assert.match(smallInput.out, /^input-zoom\s+mobile\s+.*#name/m, smallInput.out);
  assert.doesNotMatch(smallInput.out, /^input-zoom\s+desktop\s+/m, smallInput.out);

  const okInput = await run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}`
    + '<input id="name" aria-label="Name" style="font-size:16px;width:200px;height:48px;color:#111">'
    + '<input id="agree" type="checkbox" aria-label="Agree" style="font-size:12px;width:44px;height:44px"></main>');
  assert.equal(okInput.code, 0, okInput.out);
  assert.doesNotMatch(okInput.out, /^input-zoom /m, okInput.out);
});
});
