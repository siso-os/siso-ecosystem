import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { newScreenFindings, type ScreenFinding } from './index.ts';

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function run(body: string, ...extra: readonly string[]): { readonly code: number | null; readonly out: string; readonly dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'screen-rules-'));
  made.push(dir);
  const page = join(dir, 'index.html');
  writeFileSync(page, `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0;background:#fff">${body}`);
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'bin/run-screen-rules.ts'), '--url', pathToFileURL(page).href,
    '--shots', join(dir, 'shots'), ...extra], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, dir };
}

const words = '<p style="font:20px sans-serif;color:#111">Orders for today, with enough words on the page to show something.</p>';

test('a readable page with big enough buttons passes, and keeps a screenshot per size', () => {
  const r = run(`<main><h1 style="color:#000;font-size:48px">Orders</h1>${words.repeat(3)}<button style="width:200px;height:60px">Save</button></main>`);
  assert.equal(r.code, 0, r.out);
  assert.equal(readdirSync(join(r.dir, 'shots')).length, 2);
});

test('the background is what is painted behind the words, not only what their parents say', () => {
  const bar = '<div style="position:absolute;left:0;top:0;width:100%;height:80px;background:#111"></div>';
  const on = (colour: string): string => `${bar}<p style="position:relative;color:${colour};font:20px sans-serif">Menu across the top</p>${words.repeat(3)}`;
  assert.doesNotMatch(run(on('#fff')).out, /^contrast /m);
  assert.match(run(on('#333')).out, /^contrast /m);
});

test('planted faults are caught', () => {
  const r = run(`${words}<div style="width:1500px;height:4px"></div>`
    + '<button style="width:20px;height:20px;padding:0">x</button><img src="gone.png" width="40" height="40">'
    + '<button id="under" style="width:200px;height:60px">Pay</button><div style="position:fixed;inset:0"></div>'
    + '<script>console.error("boom")</script>');
  assert.equal(r.code, 1, r.out);
  for (const rule of ['overflow', 'tap-target', 'broken-image', 'covered', 'console']) assert.match(r.out, new RegExp(`^${rule} `, 'm'), r.out);
});

test('a blank page is caught, and an empty one is not measured', () => {
  const blank = run('<div style="width:10px;height:10px"></div>');
  assert.match(blank.out, /^blank /m, blank.out);
  const empty = run('');
  assert.equal(empty.code, 2, empty.out);
  assert.match(empty.out, /NOT MEASURED .*nothing was on the page/);
});

test('a page that never holds still is not measured, and no screenshot of it is kept', () => {
  const r = run(`<main>${words.repeat(3)}<p id="n"></p></main><script>const n = document.getElementById('n');
    const tick = () => { n.textContent = performance.now(); requestAnimationFrame(tick); }; tick();</script>`);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /did not hold still \(UNSTABLE_RENDER\)/);
  assert.deepEqual(readdirSync(join(r.dir, 'shots')), []);
});

test('a known finding is excused once, until it grows', () => {
  const f: ScreenFinding = { rule: 'overflow', viewport: 'mobile', route: '/', selector: 'page', detail: '', amount: 10 };
  assert.deepEqual(newScreenFindings([f], [f]), []);
  assert.equal(newScreenFindings([f, f], [f]).length, 1);
  assert.equal(newScreenFindings([{ ...f, amount: 11 }], [f]).length, 1);
});
