import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { main } from './bin/siso-walks.ts';
import { openChrome, type Browser } from '../../ui-verify/index.ts';
import { walkForms } from './form-walk.ts';
import { walkRoles, type WalkRole } from './role-walk.ts';

const MENU: Readonly<Record<string, string>> = {
  owner: '/orders /reports',
  cook: '/orders /reports /forbidden /soft-no /crash /empty /late-no /half /logout',
};
const PAGES: Readonly<Record<string, [number, string]>> = {
  '/orders': [200, '<h1>Orders</h1><script>fetch("/api/save", { method: "POST" }).catch(() => {})</script>'],
  '/reports': [200, '<h1>Reports</h1>'],
  '/secret': [200, '<h1>Pay</h1>'],
  '/forbidden': [403, '<h1>Orders</h1>'],
  '/soft-no': [200, '<h1>Access denied</h1>'],
  '/crash': [200, '<h1>Menu</h1><script>null.x</script>'],
  '/empty': [200, '<div id="root"></div>'],
  '/late-no': [200, '<h1>Staff</h1><script>setTimeout(() => { location.href = "/login" }, 250)</script>'],
  '/half': [200, '<h1>Stock</h1><script>fetch("/api/stock")</script>'],
  '/login': [200, '<h1>Sign in</h1><input type="password">'],
  '/good-form': [200, `<label>Price <input id="p" inputmode="numeric"></label><textarea name="note"></textarea>
    <input type="date" name="day"><input name="old" value="was here">
    <script>p.oninput = () => { p.value = Number(p.value.replace(/\\D/g, '')).toLocaleString('en-US') }</script>`],
  '/bad-form': [200, `<div id="top"></div><div id="box"><input name="remade"></div><input name="wiped">
    <input name="capped"><input name="pushed"><input name="front">
    <script>
      const on = (name, run) => { document.querySelector('[name=' + name + ']').oninput = run };
      on('remade', (e) => { if (e.target.value.length === 3) box.innerHTML = '<input name="remade" value="' + e.target.value + '">' });
      on('wiped', (e) => { clearTimeout(window.t); window.t = setTimeout(() => { e.target.value = '' }, 150) });
      on('capped', (e) => { e.target.value = e.target.value.slice(0, 4) });
      on('pushed', () => { top.innerHTML = ''; document.getElementById('top').textContent = 'Saved' });
      on('front', (e) => { e.target.setSelectionRange(0, 0) });
    </script>`],
};
/** The second one is the planted leak: its screen should be closed to it. */
const SEES_PAY: ReadonlySet<string> = new Set(['owner', 'leaky']);
let saves = 0;
const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname, role = /role=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
  const send = (status: number, body: string): void => {
    res.writeHead(status, { 'content-type': 'text/html' }).end(`<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">${body}`);
  };
  if (path === '/api/save') { saves++; send(200, ''); return; }
  if (path === '/api/stock') { send(403, ''); return; }
  if (path === '/') {
    const links = (MENU[role] ?? '').split(' ').filter(Boolean).map((to) => `<a href="${to}">${to.slice(1)}</a>`);
    send(200, `<h1>Home</h1><nav>${links.join(' ')}</nav>`);
    return;
  }
  if (!role && path !== '/login' && !path.endsWith('-form')) { res.writeHead(302, { location: '/login' }).end(); return; }
  if (path === '/secret' && !SEES_PAY.has(role)) { send(403, '<h1>Pay</h1>'); return; }
  const [status, body] = PAGES[path] ?? [404, '<h1>Not found</h1>'];
  send(status, body);
});
let chrome: Browser, base = '';
const dir = mkdtempSync(join(tmpdir(), 'walks-'));
before(async () => {
  // First, because a server that is already up would keep a run without a browser from ending.
  chrome = await openChrome();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const at = server.address() as AddressInfo;
  base = `http://127.0.0.1:${at.port}`;
});
after(async () => { await chrome.close(); server.close(); rmSync(dir, { recursive: true, force: true }); });

describe('in a browser', { concurrency: 4 }, () => {
  const owner: WalkRole = { name: 'owner', cookies: ['role=owner'], offered: ['/secret'] };
  const ats = (findings: readonly { rule: string; role: string; path: string }[]): string[] =>
    findings.map((f) => `${f.role} ${f.path} ${f.rule.slice('role-walk/'.length)}`).toSorted();

  test('a menu whose screens open, and a screen that stays shut to others, is clean, and nothing is saved on the way', async () => {
    const report = await walkRoles({ base, roles: [owner, { name: 'visitor', blocked: ['/secret'] }] }, chrome);
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.roles[0]?.offered, ['/orders', '/reports', '/secret']);
    assert.equal(saves, 0, 'a request that writes is refused');
  });
  test('PLANTED: an offered route that answers 403, and every other way a menu lies, is found', async () => {
    const report = await walkRoles({ base, roles: [owner, { name: 'cook', cookies: ['role=cook'], blocked: ['/secret', '/reports', '/secert'] }] }, chrome);
    assert.deepEqual(ats(report.findings), [
      'cook /crash crash', 'cook /empty blank', 'cook /forbidden refused', 'cook /half data-refused', 'cook /late-no sign-in',
      'cook /reports blocked-offered', 'cook /reports blocked-open', 'cook /secert blocked-unproven', 'cook /soft-no refused',
    ]);
  });
  test('PLANTED: a screen that opens to the wrong role, and a session that has run out, are found', async () => {
    const roles = [owner, { name: 'leaky', cookies: ['role=leaky'], offered: ['/orders'], blocked: ['/secret'] },
      { name: 'gone', cookies: ['old=1'], blocked: ['/secret'] }];
    assert.deepEqual(ats((await walkRoles({ base, roles }, chrome)).findings), ['gone / nothing-offered', 'leaky /secret blocked-open']);
    await assert.rejects(walkRoles({ base: 'https://shop.example.org', roles, env: {} }, chrome), /BEDROCK_OWN_SITES/);
  });
  test('a role may sign in by itself', async () => {
    const signIn: WalkRole['signIn'] = async (page, at) => {
      await page.open(`${at}/login`, 9_000);
      await page.read('document.cookie = "role=owner; path=/"');
    };
    const report = await walkRoles({ base, roles: [{ name: 'owner', signIn }] }, chrome);
    assert.deepEqual([report.findings, report.roles[0]?.offered], [[], ['/orders', '/reports']]);
  });
  test('fields that tidy, hold old text or take long notes are clean, and a date is listed as left out', async () => {
    const report = await walkForms({ urls: [`${base}/good-form`], settleMs: 300 }, chrome);
    assert.deepEqual(report.findings, []);
    assert.equal(report.typed, 3);
    assert.match(report.left.join(), /day: a date field is not typed into/);
  });
  test('PLANTED: a field that loses the keyboard, its text, its place or its caret is found', async () => {
    const report = await walkForms({ urls: [`${base}/bad-form`], settleMs: 300 }, chrome);
    assert.deepEqual(report.findings.map((f) => `${f.field} ${f.rule.slice('form-walk/'.length)}`), [
      'remade focus-lost', 'wiped value-jump', 'capped value-jump', 'pushed layout-shift', 'front caret-jump', 'front value-jump',
    ]);
    assert.equal(report.findings[0]?.after, 'Hel');
    await assert.rejects(walkForms({ urls: ['https://shop.example.org/'], env: {} }, chrome), /./);
  });
  test('the command reads a manifest strictly and a session only from a private file', async () => {
    const file = join(dir, 'roles.json'), cookies = join(dir, 'owner.cookies');
    const run = async (...args: string[]): Promise<[number, string]> => {
      let text = '';
      const say = (t: string): void => { text += t; };
      return [await main(args, say, say, chrome), text];
    };
    writeFileSync(cookies, 'role=owner\n', { mode: 0o600 });
    writeFileSync(file, JSON.stringify({ roles: [{ name: 'owner', cookieFile: 'owner.cookies' }] }));
    assert.deepEqual(await run('role-walk', '--url', base, '--manifest', file), [0, 'owner: 2 offered, 0 blocked\nPASS\n']);
    writeFileSync(file, JSON.stringify({ roles: [{ name: 'owner', cookieFile: 'owner.cookies', ofered: ['/secret'] }] }));
    const [code, text] = await run('role-walk', '--url', base, '--manifest', file);
    assert.deepEqual([code, /roles\[0\]\.ofered: unknown key/.test(text)], [2, true]);
    for (const [args, reason] of [
      [['--url', `${base}/orders`], /sends the visitor to \/login/],
      [['--url', `${base}/orders`, '--cookie-file', cookies], /shows no field to type into/],
    ] as const) {
      const [bad, why] = await run('form-walk', ...args);
      assert.equal(bad, 1);
      assert.match(why, reason);
    }
    assert.equal((await run('role-walk', '--url', base))[0], 2);
  });
});
