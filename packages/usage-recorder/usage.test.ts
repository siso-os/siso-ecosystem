// Ships with the part: imports only Node and the part itself, and keeps its rows in SQLite.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BATCH, controlOf, isId, MAX_QUEUE, pagePattern, plainLabel, startUsage } from './recorder.ts';
import type { Element, UsageBatch, Window } from './recorder.ts';
import { clean, createUsage, OTHER_PAGE, pageOf, SIGNED_OUT } from './usage.ts';
import type { Person, Settings, UsageDb } from './usage.ts';

const TABLE = readFileSync(new URL('usage.sql', import.meta.url), 'utf8');
const DAY = 86_400_000, NOW = Date.UTC(2026, 0, 31, 12);
const ID = '550e8400-e29b-41d4-a716-446655440000';
let made = 0;
const id = (): string => (++made).toString(16).padStart(32, '0');
type Said = Record<string, unknown>;
const page = (path: string, more: Said = {}): Said => ({ id: id(), kind: 'page', page: path, at: NOW, ...more });
const press = (path: string, control: string): Said => ({ id: id(), kind: 'press', page: path, control, at: NOW });
const batch = (app: string, ...events: Said[]): Said => ({ app, width: 'desktop', events });

const PEOPLE: Record<string, Person> = {
  olive: { id: 'p1', role: 'owner', scope: 'north' }, sam: { id: 'p2', role: 'staff', scope: 'north' }, zed: { id: 'p3', role: 'owner', scope: 'south' },
};
const READERS = new Set(['p1', 'p3']);
const settings: Settings = {
  apps: {
    office: { pages: ['/', '/orders', '/orders/:id', '/reports/2026', '/never'] },
    join: { pages: ['/join', '/join/address'], pagesOnly: true, signedOut: true },
  },
  who: (r) => PEOPLE[r.headers.get('authorization') ?? ''] ?? null,
  mayRead: (p) => READERS.has(p.id),
  people: (scope) => (scope === 'north' ? [{ id: 'p1', name: 'Olive Stone' }, { id: 'p2', name: 'Sam Đặng' }] : []),
  signedOutScope: 'north', now: () => NOW,
};
interface Site {
  readonly db: UsageDb; readonly usage: ReturnType<typeof createUsage>; rows(): Said[];
  post(who: string, body: unknown): Promise<number>; get(who: string, query?: string): Promise<{ status: number; body: Said }>;
}
function site(over: Partial<Settings> = {}): Site {
  const lite = new DatabaseSync(':memory:');
  lite.exec(TABLE);
  const db: UsageDb = { query: (sql, values) => Promise.resolve(lite.prepare(sql.replaceAll('$', '?')).all(...values)) };
  const usage = createUsage(db, { ...settings, ...over });
  const ask = async (who: string, init: RequestInit, query = ''): Promise<Response> => {
    const answer = await usage.handle(new Request(`https://a.example/api/usage${query}`, { ...init, headers: { authorization: who } }));
    assert.ok(answer);
    return answer;
  };
  return {
    db, usage, rows: () => lite.prepare('select * from usage_event order by id').all(),
    post: async (who, body) => (await ask(who, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })).status,
    get: async (who, query) => { const r = await ask(who, {}, query); return { status: r.status, body: await r.json() as Record<string, unknown> }; },
  };
}

test('an address loses its query, hash, ids, tokens and emails, and keeps the names of pages', () => {
  assert.equal(pagePattern(`/orders/${ID}?token=secret#note`), '/orders/:id');
  assert.equal(pagePattern('/orders/987654321/'), '/orders/:id');
  assert.equal(pagePattern('/join/eyJhbGciOiJIUzI1NiJ9_secret'), '/join/:id');
  assert.equal(pagePattern('/users/ann%40example.com/edit'), '/users/:id/edit');
  assert.equal(pagePattern('/a%3Fsecret=1'), '/a');
  assert.equal(pagePattern('/settings/notification-preferences'), '/settings/notification-preferences');
  assert.equal(pagePattern('/%E0%A4%A'), '/:id', 'an address that cannot be read is not passed on');
  assert.deepEqual(['ab12cd34', 'step-2', 'v4', 'abcdefghijklmnopqrst'].map(isId), [true, false, false, true]);
});

test('a page is only ever one from the product\'s list', () => {
  const pages = ['/', '/orders/:id', '/orders/new', '/reports/2026'];
  const asked = ['/', '/orders/:id', '/orders/new', '/reports/:id', `/orders/${ID}`, '/people/ann-smith', 'javascript:alert(1)'];
  assert.deepEqual(asked.map((a) => pageOf(pages, a)), ['/', '/orders/:id', '/orders/new', '/reports/2026', '/orders/:id', OTHER_PAGE, OTHER_PAGE]);
});

function el(tagName: string, attrs: Record<string, string> = {}, text = '', parentElement: Element | null = null, picture = false): Element {
  return {
    tagName: tagName.toUpperCase(), parentElement, textContent: text, getAttribute: (n) => attrs[n] ?? null, querySelector: () => (picture ? {} : null),
  };
}
test('a press gives the screen\'s own words and never a person, a message or anything typed', () => {
  for (const no of ['ann@example.com', 'Bearer tok123', 'Room #42', 'https://a.example/x', 'one two three four five six', 'x'.repeat(41), '', null]) {
    assert.equal(plainLabel(no), null);
  }
  const row = el('tr');
  const says: [Element, string | null, string[]?][] = [
    [el('button', {}, ' Save\n changes '), 'Save changes'],
    [el('span', {}, 'x', el('button', { 'aria-label': 'Close' })), 'Close'],
    [el('input', { 'aria-label': 'Password' }, 'secret'), '[field]'],
    [el('textarea', {}, 'a private message'), '[field]'],
    [el('select', {}, 'Ann'), '[select]'],
    [el('div', {}, 'just text'), null],
    [el('button', {}, 'Ann Smith', row), '[button]'],
    [el('button', {}, 'Ann Smith', el('div', { 'data-use-data': '' })), '[button]'],
    [el('a', { href: `https://a.example/people/${ID}` }, 'Ann Smith'), '[link]'],
    [el('button', {}, 'Ann Smith', null, true), '[button]'],
    [el('button', {}, 'Message Ánn'), '[button]', ['Ann Smith']],
    [el('button', {}, 'Annual report'), 'Annual report', ['Ann Smith']],
    [el('button', {}, 'Ann Smith', el('div', {}, '', row)), '[button]'],
    [el('button', { 'data-use': 'Open profile' }, 'Ann Smith', row), 'Open profile'],
    [el('button', { 'data-use': 'Ann Smith' }, '', row), '[button]', ['Ann Smith']],
    [el('button', {}, 'Show password', el('div', { 'data-use-off': '' })), null],
    [el('a', { href: '/orders' }, 'Orders', el('li', {}, '', el('nav'))), 'Orders'],
  ];
  for (const [target, want, names] of says) assert.equal(controlOf(target, names), want);
});

interface Fake {
  readonly w: Window; readonly sent: UsageBatch[]; go(path: string): void; press(e: Element): void; fire(type: string): void; later(): Promise<void>;
}
function browser(send: (url: string, body: Blob) => boolean, answer: () => Promise<unknown> = () => Promise.resolve()): Fake {
  const heard = new Map<string, Set<(e: { target?: unknown }) => void>>(), sent: UsageBatch[] = [];
  let read: Promise<unknown> = Promise.resolve();
  const addEventListener: Window['addEventListener'] = (type, f) => { heard.set(type, (heard.get(type) ?? new Set()).add(f)); };
  const removeEventListener: Window['addEventListener'] = (type, f) => { heard.get(type)?.delete(f); };
  const location = { pathname: '/' }, state = (...args: unknown[]): void => { location.pathname = String(args[2]); };
  const w: Window = {
    location, innerWidth: 390, history: { pushState: state, replaceState: state }, crypto,
    document: { visibilityState: 'visible', addEventListener, removeEventListener }, addEventListener, removeEventListener,
    navigator: { sendBeacon: (url, body) => {
      const before = read;
      read = (async () => { await before; sent.push(JSON.parse(await body.text()) as UsageBatch); })();
      return send(url, body);
    } },
    fetch: answer,
  };
  const fire = (type: string, e = {}): void => { for (const f of heard.get(type) ?? []) f(e); };
  return {
    w, sent, fire, go: (path) => { w.history.pushState({}, '', path); }, press: (target) => { fire('click', { target }); }, later: async () => { await read; },
  };
}
const seen = (sent: readonly UsageBatch[]): unknown[] => sent.flatMap((b) => b.events).map((e) => [e.kind, e.page, e.control ?? e.from ?? null]);

test('pages, presses and steps are sent together, and in a quiet time only pages are', async () => {
  const b = browser(() => true);
  let quiet = false;
  const usage = startUsage({ app: 'office', endpoint: '/u', pagesOnly: () => quiet }, b.w);
  assert.equal(startUsage({ app: 'other', endpoint: '/u' }, b.w), usage, 'a second start keeps the first');
  const save = el('button', {}, 'Save');
  b.press(save);
  quiet = true;
  b.press(save);
  b.go(`/orders/${ID}?a=1`);
  await Promise.resolve();
  usage.step('Your Address');
  quiet = false;
  b.press(save);
  b.fire('pagehide');
  await b.later();
  assert.deepEqual(seen(b.sent), [['page', '/', null], ['press', '/', 'Save'], ['page', '/orders/:id', '/'],
    ['page', '/orders/:id/your-address', '/orders/:id'], ['press', '/orders/:id/your-address', 'Save']]);
  assert.deepEqual([b.sent[0]?.app, b.sent[0]?.width], ['office', 'phone']);
  usage.stop();
  const before = b.sent.length;
  b.go('/orders');
  b.press(save);
  await b.later();
  assert.equal(b.sent.length, before, 'stopped is stopped');
});

test('whatever breaks, the page goes on, and what waits stays small', async () => {
  let asked = 0;
  const b = browser(() => { throw new Error('no beacon'); }, () => { asked++; return Promise.reject(new Error('dead server')); });
  const usage = startUsage({ app: 'office', endpoint: '/u', knownNames: () => { throw new Error('the app\'s own bug'); } }, b.w);
  b.press(el('button', {}, 'Save'));
  usage.stop();
  const again = startUsage({ app: 'office', endpoint: '/u' }, b.w);
  for (let i = 0; i < 3 * MAX_QUEUE; i++) b.press(el('button', {}, 'Save'));
  again.stop();
  await b.later();
  assert.equal(again.lost(), asked - 1);
  assert.equal(asked, 1 + Math.ceil((3 * MAX_QUEUE + 1) / BATCH), 'each batch is asked once and never again');
  assert.doesNotThrow(() => { startUsage({ app: 'office', endpoint: '/u' }).step('x'); }, 'on a server it does nothing');
});

test('an app that signs in with a header sends it', async () => {
  const b = browser(() => true), inits: unknown[] = [];
  const w: Window = { ...b.w, fetch: (_url, init) => { inits.push(init); return Promise.resolve(); } };
  startUsage({ app: 'office', endpoint: '/u', headers: () => ({ authorization: 'Bearer t' }) }, w).stop();
  assert.equal(b.sent.length, 0);
  assert.deepEqual((inits[0] as { headers: unknown }).headers, { 'content-type': 'application/json', authorization: 'Bearer t' });
});

test('who and role come from the session, and a batch that names anybody is refused', async () => {
  const s = site();
  assert.equal(await s.post('sam', { ...batch('office', page('/orders')), role: 'owner' }), 422);
  assert.equal(await s.post('sam', batch('office', page('/orders', { person: 'p1' }))), 422);
  assert.equal(await s.post('sam', batch('__proto__', page('/orders'))), 422);
  assert.equal(await s.post('sam', '{'), 422);
  assert.equal(await s.post('sam', 'x'.repeat(33_000)), 413);
  assert.equal(await s.post('', batch('office', page('/orders'))), 401);
  assert.equal(s.rows().length, 0);
  const twice = batch('office', page('/orders'));
  assert.deepEqual([await s.post('sam', twice), await s.post('sam', twice)], [204, 204]);
  assert.deepEqual(s.rows().map((r) => [r['person'], r['role'], r['scope'], r['times']]), [['p2', 'staff', 'north', 1]]);
});

test('the server takes out what a browser should not have sent', () => {
  const events = [page(`/orders/${ID}?token=abc`, { from: '/people/ann-smith', at: NOW + DAY }), press('/orders', 'ann@example.com'),
    press('/orders', 'Message Dang'), press('/orders', 'Save'), press('/orders', '[link]'), page('/orders', { control: 'typed', at: 0 })];
  assert.deepEqual(clean(batch('office', ...events), settings.apps, NOW, ['Sam Đặng', 'Sam Dang'])?.events.map((e) => [e.page, e.from, e.control, e.at]), [
    ['/orders/:id', OTHER_PAGE, null, NOW], ['/orders', null, '[control]', NOW], ['/orders', null, '[control]', NOW],
    ['/orders', null, 'Save', NOW], ['/orders', null, '[link]', NOW], ['/orders', null, null, NOW - 7 * DAY]]);
});

test('signed out counts only where the product says so, and pages only', async () => {
  const s = site();
  assert.equal(await s.post('', batch('join', page('/join'), press('/join', 'Next'))), 204);
  assert.deepEqual(s.rows().map((r) => [r['person'], r['role'], r['scope'], r['kind']]), [[null, SIGNED_OUT, 'north', 'page']]);
});

test('a quiet time holds on the server too', async () => {
  const s = site({ pagesOnly: (person) => person?.id === 'p2' });
  for (const who of ['sam', 'olive']) await s.post(who, batch('office', page('/orders'), press('/orders', 'Save')));
  assert.deepEqual(s.rows().map((r) => `${String(r['person'])} ${String(r['kind'])}`).toSorted(), ['p1 page', 'p1 press', 'p2 page']);
});

test('a lost count costs nobody the page, and the owner of the server is told', async () => {
  const lost: unknown[] = [], onLost = (e: unknown): void => { lost.push(e); };
  const db: UsageDb = { query: () => Promise.reject(new Error('the database is down')) };
  const ask = (over: Partial<Settings>): Promise<Response | null> => createUsage(db, { ...settings, onLost, ...over }).handle(
    new Request('https://a.example/api/usage', { method: 'POST', headers: { authorization: 'sam' }, body: JSON.stringify(batch('office', page('/orders'))) }));
  assert.equal((await ask({}))?.status, 204);
  assert.equal((await ask({ who: () => { throw new Error('no sessions'); } }))?.status, 204);
  assert.equal(lost.length, 2);
});

test('one person cannot flood it, and another site cannot post to it', async () => {
  const s = site();
  let status = 204, n = 0;
  while (status === 204 && n < 200) { status = await s.post('sam', batch('office', page('/orders'))); n++; }
  assert.deepEqual([status, n, await s.post('olive', batch('office', page('/orders')))], [429, 121, 204]);
  const other = new Request('https://a.example/api/usage', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site', authorization: 'zed' }, body: '{}' });
  assert.equal((await s.usage.handle(other))?.status, 403);
  assert.equal(await s.usage.handle(new Request('https://a.example/other')), null);
});

test('only those who may read it can, and only their own tenant', async () => {
  const s = site();
  await s.post('sam', batch('office', page('/orders'), page(`/orders/${ID}`, { from: '/orders' }), press('/orders/:id', 'Save'), page('/secret')));
  await s.post('olive', batch('office', page('/orders', { at: NOW - DAY })));
  assert.deepEqual([(await s.get('')).status, (await s.get('sam')).status, (await s.get('olive', '?days=0')).status], [401, 403, 422]);
  const { status, body } = await s.get('olive');
  assert.equal(status, 200);
  assert.deepEqual([body['views'], body['presses'], body['people']], [4, 1, 2]);
  assert.deepEqual(body['steps'], [{ app: 'office', from: '/orders', to: '/orders/:id', times: 1 }]);
  assert.deepEqual(body['controls'], [{ app: 'office', page: '/orders/:id', control: 'Save', presses: 1, people: 1 }]);
  assert.deepEqual((body['unused'] as { page: string }[]).map((u) => u.page), ['/', '/reports/2026', '/never', '/join', '/join/address']);
  assert.deepEqual((body['byPerson'] as { name: string }[]).map((p) => p.name), ['Sam Đặng', 'Olive Stone']);
  assert.deepEqual((body['daily'] as { day: string }[]).map((d) => d.day), ['2026-01-30', '2026-01-31']);
  const views = async (who: string, query: string): Promise<unknown> => (await s.get(who, query)).body['views'];
  assert.deepEqual([await views('olive', '?who=sam'), await views('olive', '?who=p1'), await views('olive', '?role=owner'),
    await views('olive', '?days=1'), await views('olive', '?app=join'), await views('olive', '?who=nobody'), await views('zed', '')], [3, 1, 1, 3, 0, 0, 0]);
});

test('old events become daily totals by themselves, and doing it again changes nothing', async () => {
  let now = NOW;
  const s = site({ now: () => now });
  const old = (at: number): Said => page('/orders', { at });
  await s.post('sam', batch('office', old(NOW - 1000), old(NOW), press('/orders', 'Save')));
  now = NOW + 91 * DAY;
  await s.post('olive', batch('office', page('/orders', { at: now })));
  const total = (): unknown[] => s.rows().map((r) => [r['person'], r['kind'], r['times'], r['daily']]).toSorted((a, b) => String(a).localeCompare(String(b)));
  const want = [['p1', 'page', 1, 0], ['p2', 'page', 2, 1], ['p2', 'press', 1, 1]];
  assert.deepEqual(total(), want);
  await Promise.all([s.usage.tidy(), s.usage.tidy()]);
  assert.deepEqual(total(), want);
  assert.equal((await s.get('olive', '?days=100')).body['views'], 3);
  assert.throws(() => createUsage(s.db, { ...settings, keepDays: 7 }), /keepDays/);
});
