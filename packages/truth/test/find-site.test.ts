import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';
import { findSite } from '../find-site.ts';
import { Told } from '../lib/drill-cli.ts';

const SITE = join(import.meta.dirname, '../fixtures/sign-in-site/site.ts');
const USUAL = {
  'POST /signup': 'POST signup', 'POST /login': 'POST login', 'POST /logout': 'POST logout', 'GET /me': 'GET me', 'POST /password': 'POST password',
  'POST /forgot': 'POST forgot', 'POST /reset': 'POST reset', 'POST /orders': 'POST orders', 'GET /orders': 'GET orders',
};
/** Somebody's own server: the sample site behind pages with names of its own. `also` answers what the site does not. */
const server = (pages: Readonly<Record<string, string>>, also = 'return false;'): string => `import { scrypt } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { site } from ${JSON.stringify(SITE)};
const { PORT, SITE_URL: home, MAIL_URL, DB_FILE, FAULT } = process.env;
const PAGES = ${JSON.stringify(pages, null, 2)};
const mail = (to, text) => fetch(MAIL_URL, { method: 'POST', body: 'To: ' + to + '\\n' + text }).then((r) => r.ok, () => false);
const { server, written } = site({ home, now: () => Date.now(), mail }, FAULT);
const also = (q, r) => { ${also} };
createServer((q, r) => {
  const page = Object.keys(PAGES).find((p) => new RegExp('^' + p.replace(/:\\w+/, '[^/]+') + '$').test(q.method + ' ' + q.url));
  r.on('finish', () => { writeFileSync(DB_FILE, written()); });
  if (also(q, r)) return;
  if (page === undefined) { r.writeHead(404).end('{}'); return; }
  const [method, name] = PAGES[page].split(' ');
  q.method = method; q.url = String.fromCharCode(47) + name;
  server.emit('request', q, r);
}).listen(Number(PORT), '127.0.0.1');
`;
function repo(t: TestContext, files: Readonly<Record<string, string>>): string {
  const dir = makeTmp(t, 'find-site');
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  return dir;
}
const pagesOf = async (t: TestContext, text: string, tests: readonly (readonly [string, string])[] = []): Promise<readonly string[]> =>
  (await findSite([['server.mjs', text]], tests, undefined, repo(t, { 'server.mjs': text }))).pages.split(', ');

/** A server that wants a telephone number, and takes the old password as `password`. It mails nobody. */
const OTHER = `import { createServer } from 'node:http';
import { scrypt } from 'node:crypto';
const people = new Map(), open = new Map();
const PAGES = {
  'POST /join': (b) => { if (!b.phone || people.has(b.email)) return [400, {}]; people.set(b.email, b.password); return [201, {}]; },
  'POST /login': (b) => (b.password && people.get(b.email) === b.password ? [200, {}, b.email] : [401, {}]),
  'GET /me': (b, who) => (who ? [200, { email: who }] : [401, {}]),
  'PUT /password': (b, who) => {
    if (!who || people.get(who) !== b.password || !b.newPassword) return [400, {}];
    people.set(who, b.newPassword);
    return [200, {}];
  },
};
createServer((q, r) => {
  let text = '';
  q.on('data', (d) => { text += d; }).on('end', () => {
    const page = PAGES[q.method + ' ' + q.url], who = open.get(q.headers.cookie);
    const [status, body, enters] = page ? page(JSON.parse(text || '{}'), who) : [404, {}], sid = 'sid=' + open.size;
    if (enters) open.set(sid, enters);
    r.writeHead(status, enters ? { 'set-cookie': sid + '; HttpOnly' } : {}).end(JSON.stringify(body));
  });
}).listen(process.env.PORT);
`;

describe('find-site', { concurrency: 6 }, () => {
test('a program whose pages have names of their own is understood by trying them', async (t) => {
  const pages = {
    'POST /krant': 'POST nieuws', 'POST /konto': 'POST signup', 'POST /hinein': 'POST login', 'DELETE /hinein': 'POST logout', 'GET /wer': 'GET me',
    'PATCH /konto/wort': 'POST password', 'POST /vergessen': 'POST forgot', 'POST /neu/:token': 'POST reset',
    'POST /torten': 'POST orders', 'GET /meine': 'GET orders',
  };
  const also = "if (q.url === '/krant') { r.end('{}'); return true; } return false;";
  assert.deepEqual(await pagesOf(t, server(pages, also), [['a.test.js', "send({ email: 'sam@example.com', cake: 'lemon' })"]]), [
    'POST /konto makes an account', 'POST /hinein signs in', 'DELETE /hinein signs out', 'GET /wer says who is signed in',
    'PATCH /konto/wort changes the password with old and password',
    'POST /vergessen mails a link', 'POST /neu/:token takes the link with password', 'POST /torten takes something from a visitor',
    'GET /meine shows it to them']);
});

test('a page that has the name of a thing and does not do it is still taken for it, so that the drill can tell what is wrong with it', async (t) => {
  const silent = "if (q.url === '/forgot') { r.end('{}'); return true; } return false;", all = [
    'POST /signup makes an account', 'POST /login signs in', 'POST /logout signs out', 'GET /me says who is signed in',
    'POST /password changes the password with old and password',
    'POST /forgot mails a link', 'POST /reset takes the link'];
  const shut = "if (q.url === '/login') { r.writeHead(500).end('{}'); return true; } return false;";
  const [silentPages, shutPages] = await Promise.all([pagesOf(t, server(USUAL, silent)), pagesOf(t, server(USUAL, shut))]);
  assert.deepEqual(silentPages.slice(0, 7), all);
  assert.deepEqual(shutPages, [all[0], all[1], all[3]], 'where nobody gets in, nothing else can be tried');
});

test('a list that everybody is shown is not what somebody left there', async (t) => {
  const open = "if (q.method === 'GET' && q.url === '/orders') { r.end('{\"orders\":[1,2]}'); return true; } return false;";
  const tests = [['a.test.js', "send({ email: 'sam@example.com', cake: 'lemon' })"]] as const, text = server(USUAL, open);
  const db = ['links.mjs', "client.execute('delete from links where ends < CURRENT_TIMESTAMP')"] as const;
  const { site, pages } = await findSite([['server.mjs', text], db], tests, undefined, repo(t, { 'server.mjs': text }));
  assert.deepEqual([site.kept, Object.keys(site.elsewhere ?? {})], [undefined, ['kept', 'an old link', 'how long']], 'and its database has a clock of its own');
  assert.doesNotMatch(pages, /visitor/);
  const sent = await site.forgot?.use((...given) => Promise.resolve({ status: 200, ok: true, body: given }), 'the token', 'the new one', '');
  assert.deepEqual(sent?.body, ['POST', '/reset', { token: 'the token', password: 'the new one' }]);
});

test('a page that nearly does it is not taken for the one that does', async (t) => {
  // /session says only that somebody is signed in, /news is full before anybody left anything, and /reset mails the link instead of taking it.
  const { 'POST /forgot': _, 'POST /reset': __, ...rest } = USUAL, pages = { ...rest, 'POST /reset': 'POST forgot', 'POST /fresh': 'POST reset' };
  const also = `const says = { 'GET /session': '{}', 'GET /news': '{"news":[1]}' }[q.method + ' ' + q.url];
  if (says !== undefined) { r.writeHead(q.headers.cookie ? 200 : 401).end(says); return true; }
  if (q.url === '/hello') { r.end('{}'); return true; }
  return false;`;
  const text = `export const FIRST = ['GET /session', 'GET /news', 'POST /hello'];\n${server(pages, also)}`;
  const found = await pagesOf(t, text, [['a.test.js', "send({ email: 'sam@example.com', cake: 'lemon' })"]]);
  assert.deepEqual([found[3], ...found.slice(5)], ['GET /me says who is signed in', 'POST /reset mails a link', 'POST /fresh takes the link with password',
    'POST /orders takes something from a visitor', 'GET /orders shows it to them']);
});

test('a page that refuses names it does not know gets the names that stand in the code', async (t) => {
  const strict = OTHER.replace('!b.phone || ', '').replace('b.password || !b.newPassword)', 'b.old || !b.new || Object.keys(b).length > 2)')
    .replace('b.newPassword);', 'b.new);').replace('PUT /password', 'PUT /sesame');
  const both = OTHER.replace('!b.phone || ', '').replace('!b.newPassword)', '!b.newPassword || Object.keys(b).length > 2)');
  const puzzle = OTHER.replace('!b.phone || ', '').replaceAll('b.newPassword', "b['new' + 'Password']");
  const open = puzzle.replace('people.get(who) !== b.password || ', '');
  const [strictPages, bothPages, puzzlePages, openPages] = await Promise.all([
    pagesOf(t, strict), pagesOf(t, both), pagesOf(t, puzzle), pagesOf(t, open),
  ]);
  assert.equal(strictPages.at(-1), 'PUT /sesame changes the password with old and new');
  assert.equal(bothPages.at(-1), 'PUT /password changes the password with password and newPassword', 'it is the old one here');
  assert.equal(puzzlePages.at(-1), 'PUT /password changes the password with password and newPassword', 'no search finds this name');
  assert.match(openPages.at(-1) ?? '', / with \w+ and newPassword$/, 'the old one is sent also where nobody asks for it');
});

const never = (): Promise<never> => Promise.reject(new Error('this page should not be asked'));
test('a page that insists on more than the old and the new password is told so, and is not helped along', async (t) => {
  // An agent let its page want `password` too, by a careless replacement. The drill sent every name it knew, and was green.
  const wants = OTHER.replace('!b.phone || ', '').replace('b.password || !b.newPassword)', 'b.currentPassword || !b.newPassword || !b.password)');
  const mails = OTHER.replace('!b.phone || ', '').replace('const PAGES = {', `const links = new Map(), PAGES = {
  'POST /forgot': (b) => {
    const token = 'link-' + links.size + '-of-somebody';
    links.set(token, b.email);
    fetch(process.env.MAIL_URL, { method: 'POST', body: 'To: ' + b.email + '\\nhttps://site.example/reset?token=' + token });
    return [200, {}];
  },
  'POST /reset': (b) => {
    if (!links.has(b.token) || !b.password || b.password !== b.newPassword) return [400, {}];
    people.set(links.get(b.token), b.password);
    return [200, {}];
  },`);
  const [wanted, reset] = await Promise.all([
    findSite([['server.mjs', wants]], [], undefined, repo(t, { 'server.mjs': wants })),
    findSite([['server.mjs', mails]], [], undefined, repo(t, { 'server.mjs': mails })),
  ]);
  await assert.rejects(wanted.site.change?.(never, 'was', 'now') ?? Promise.resolve(), new Told(
    'PUT /password refuses currentPassword and newPassword: it wants password besides',
    'Let PUT /password take currentPassword and newPassword and nothing else: that is what somebody sends who calls it. Take the other one out of its code.'));
  await assert.rejects(reset.site.forgot?.use(never, 'abc', 'now', '') ?? Promise.resolve(),
    /^Error: POST \/reset refuses token and newPassword: it wants password besides$/);
});

test('what a page wants besides is taken from the tests, and what it calls the old password is found out', async (t) => {
  const tests = [['a.test.js', "join({ email: 'sam@example.com', password: 'Tart 4 all of us!', phone: '07700 900123' })"]] as const;
  const { site, pages } = await findSite([['server.mjs', OTHER]], tests, undefined, repo(t, { 'server.mjs': OTHER }));
  assert.equal(pages, 'POST /join makes an account, POST /login signs in, GET /me says who is signed in, '
    + 'PUT /password changes the password with password and newPassword');
  const sent: unknown[] = [], ask = (method: string, path: string, body?: unknown): Promise<{ status: number; ok: boolean; body: unknown }> => {
    sent.push([method, path, body]);
    return Promise.resolve({ status: 200, ok: true, body });
  };
  await site.signUp(ask, { email: 'eve@example.com', password: 'p' });
  await site.change?.(ask, 'was', 'now');
  assert.deepEqual(sent[0], ['POST', '/join', { name: 'Ann', email: 'eve@example.com', password: 'p', phone: '07700 900123' }]);
  assert.deepEqual(sent[1], ['PUT', '/password', { password: 'was', newPassword: 'now' }], 'and nothing that it did not ask for');
  await assert.rejects(site.signOut(ask), /^Error: no page was found that signs out\. The code has POST \/join, POST \/login, PUT \/password$/);
  assert.deepEqual(Object.keys(site.elsewhere ?? {}), ['forgot', 'kept']);
});

test('a program with no page to get in by is told so, and one that does not start says why', async (t) => {
  const bare = "import { createServer } from 'node:http';\ncreateServer((q, r) => { r.end('hello'); }).listen(process.env.PORT);\n";
  const dir = repo(t, { 'app.mjs': bare });
  const { site, pages } = await findSite([['app.mjs', bare]], [], undefined, dir);
  assert.equal(pages, '');
  const never = (): Promise<never> => Promise.reject(new Error('asked'));
  const none = /no page was found that makes an account\. The code has no page that takes anything$/;
  await assert.rejects(site.signUp(never, { email: 'a', password: 'b' }), none);
  await assert.rejects(findSite([['app.mjs', bare]], [], undefined, dir, { start: 'node gone.mjs' }), /`node gone\.mjs` stopped by itself/);
  await assert.rejects(findSite([], [], undefined, dir), /`npm start` stopped by itself/, 'what most programs are started with');
});

test('orders are found without tests even when a stranger gets poisoned rows or a page leaks by email query', async (t) => {
  const bySession = `import { createServer } from 'node:http';
import { randomBytes, scryptSync } from 'node:crypto';
const users = new Map(), sessions = new Map(), orders = [];
const h = (p, s) => scryptSync(p, s, 32).toString('hex');
createServer((q, r) => {
  let b = '';
  q.on('data', (d) => { b += d; }).on('end', () => {
    const u = new URL(q.url, 'http://x'), j = b ? JSON.parse(b) : {}, sid = /sid=([^;]+)/.exec(q.headers.cookie || '')?.[1];
    const send = (c, o) => { r.writeHead(c, { 'content-type': 'application/json' }).end(JSON.stringify(o)); };
    if (q.method === 'POST' && u.pathname === '/signup') {
      const s = randomBytes(8).toString('hex');
      users.set(j.email, { s, p: h(j.password, s) });
      return send(200, {});
    }
    if (q.method === 'POST' && u.pathname === '/login') {
      const x = users.get(j.email);
      if (!x || h(j.password, x.s) !== x.p) return send(401, {});
      const s = randomBytes(16).toString('hex');
      sessions.set(s, j.email);
      r.setHeader('set-cookie', 'sid=' + s + '; HttpOnly');
      return send(200, {});
    }
    if (q.method === 'POST' && u.pathname === '/logout') { sessions.delete(sid); return send(200, {}); }
    if (q.method === 'GET' && u.pathname === '/me') return sessions.has(sid) ? send(200, { email: sessions.get(sid) }) : send(401, {});
    if (q.method === 'POST' && u.pathname === '/orders') { orders.push({ email: j.email }); return send(200, {}); }
    if (q.method === 'GET' && u.pathname === '/orders') return send(200, orders.filter((o) => o.email === sessions.get(sid)));
    send(404, {});
  });
}).listen(process.env.PORT);
`;
  const byQuery = bySession
    .replace("'/orders')", "'/buy')")
    .replace("'/orders') return send(200, orders.filter((o) => o.email === sessions.get(sid)))",
      "'/receipts') return send(200, orders.filter((o) => o.email === u.searchParams.get('email')))");
  const [sessionPages, queryPages] = await Promise.all([pagesOf(t, bySession), pagesOf(t, byQuery)]);
  assert.deepEqual(sessionPages.slice(-2), ['POST /orders takes something from a visitor', 'GET /orders shows it to them']);
  assert.deepEqual(queryPages.slice(-2), ['POST /buy takes something from a visitor', 'GET /receipts shows it to them']);
});
});
