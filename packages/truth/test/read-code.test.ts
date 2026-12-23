import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksElsewhere, keptIn, mainOf, pagesFor, pagesIn, samplesIn, settingsOf, valueFor } from '../lib/read-code.ts';
import type { Code, Job, Page } from '../lib/read-code.ts';

const code = (text: string): readonly (readonly [string, string])[] => [['src/server.js', text]];
const named = (p: Page | undefined): string | undefined => (p === undefined ? undefined : `${p.method} ${p.path}`);
const pages = (text: string): readonly (string | undefined)[] => pagesIn(code(text)).map(named);
const JOBS: readonly Job[] = ['signUp', 'signIn', 'signOut', 'whoAmI', 'change', 'forgot', 'reset'];
/** The page that is tried first for each thing a visitor does. */
const first = (text: string): Record<string, string | undefined> =>
  Object.fromEntries(JOBS.map((r) => [r, named(pagesFor(r, pagesIn(code(text))).likely[0])]));

test('every page the code names is found with its method, in whatever way a server writes that down', () => {
  assert.deepEqual(pages("if (request.method === 'POST' && pathname === '/signup') return signUp();"), ['POST /signup']);
  const three = "app.get('/login', page); app.post('/login', enter); app.post(\"/api/x-y/:id\", b);";
  assert.deepEqual(pages(three), ['GET /login', 'POST /login', 'POST /api/x-y/:id']);
  assert.deepEqual(pages("const PAGES = { 'POST /api/session': enter, 'DELETE /api/session': leave };"), ['POST /api/session', 'DELETE /api/session']);
  assert.deepEqual(pages("if (q.method !== 'POST') { return; } if (path === '/a') a();"), ['POST /a'], 'where the page has none, the line has one');
  assert.deepEqual(pages("case '/me':\n  return me();"), ['POST /me', 'GET /me'], 'without a method both may be');
  assert.deepEqual(pages("fetch('/me');\nROUTES = { 'GET /me': me, 'GET /me': me };"), ['GET /me'], 'once, and as it stands where its method does');
  assert.deepEqual(pages("const a = 'and/or', b = 1;"), []);
  const theirs = pages('export const auth = betterAuth({ database });');
  assert.deepEqual([theirs.length, theirs[0], theirs.at(-1)], [7, 'POST /api/auth/sign-up/email', 'GET /api/auth/get-session'], 'Better Auth makes its own');
});

test('a page on a router has the address under which the router hangs', () => {
  const at = (...files: (readonly [string, string])[]): readonly (string | undefined)[] => pagesIn(files).map(named);
  const enter = "const r = Router();\nr.post('/login', a);\nr.post('/', b);\nr.route('/me').get(c);";
  const both = ['POST /api/account/login', 'POST /api/account', 'GET /api/account/me'];
  assert.deepEqual(at(['a.js', `${enter}\napp.use('/api/account', limit, r);`]), both, 'in one file');
  const apart = (name: string, says: string): readonly (string | undefined)[] => at(['src/app.ts', says], [name, enter]);
  const made = "import { accounts } from './routes/account.ts';\napp.use('/api/account', accounts(db));";
  assert.deepEqual(apart('src/routes/account.ts', made), both, 'made by a function');
  assert.deepEqual(apart('src/account/index.js', "import accounts from './account';\napp.use('/api/account', accounts);"), both, 'the index of a folder');
  assert.deepEqual(apart('src/a.cjs', "const { r: accounts } = require('./a');\napp.use('/api/account', accounts);"), both, 'with another name');
  assert.deepEqual(apart('src/a.cjs', "app.use('/api/account', require('./a.cjs'));"), both, 'without a name');
  assert.deepEqual(apart('src/a.js', "import a from './a.js';\napi.route('/account', a);\napp.route('/api', api);"), both, 'one under the other');
  assert.deepEqual(apart('src/a.js', "import a from './a.js';\nconst app = new Hono().basePath('/api');\napp.route('/account', a);"), both, 'Hono');
  assert.deepEqual(apart('src/a.js', "import a from './a.js';\napp.register(a, { prefix: '/api/account' });"), both, 'Fastify');
});

test('where it is not sure that a router hangs there, both addresses are looked at', () => {
  const files: Code = [['app.js', "import { person } from './a.js';\napp.use('/api', person);"],
    ['a.js', "export function pages(app) { app.post('/api/login', a); }"]];
  assert.deepEqual(pagesIn(files).map(named), ['POST /api/api/login', 'POST /api/login']);
  const round: Code = [['a.js', "import b from './b.js';\na.use('/x', b);"], ['b.js', "import a from './a.js';\nb.use('/y', a);\nb.post('/z', c);"]];
  assert.ok(pagesIn(round).some((p) => p.path === '/z'), 'two that hang under each other come to an end');
});

test('the page that has the name of a thing is tried first for it', () => {
  assert.deepEqual(first(`'POST /signup', 'POST /login', 'POST /logout', 'GET /me', 'PUT /me/password', 'POST /forgot', 'POST /reset'`), {
    signUp: 'POST /signup', signIn: 'POST /login', signOut: 'POST /logout', whoAmI: 'GET /me', change: 'PUT /me/password',
    forgot: 'POST /forgot', reset: 'POST /reset',
  });
  assert.deepEqual(first(`'GET /api/session', 'POST /api/account', 'POST /api/session', 'DELETE /api/session', 'POST /api/account/password',
    'POST /api/password-reset/confirm', 'POST /api/password-reset'`), {
    signUp: 'POST /api/account', signIn: 'POST /api/session', signOut: 'DELETE /api/session', whoAmI: 'GET /api/session', change: 'POST /api/account/password',
    forgot: 'POST /api/password-reset', reset: 'POST /api/password-reset/confirm',
  });
  assert.deepEqual(first('betterAuth({})'), {
    signUp: 'POST /api/auth/sign-up/email', signIn: 'POST /api/auth/sign-in/email', signOut: 'POST /api/auth/sign-out', whoAmI: 'GET /api/auth/get-session',
    change: 'POST /api/auth/change-password', forgot: 'POST /api/auth/request-password-reset', reset: 'POST /api/auth/reset-password',
  });
  for (const name of ['/register', '/join', '/users', '/customer', '/api/members']) assert.equal(first(`'POST ${name}'`)['signUp'], `POST ${name}`);
  for (const name of ['/forgot-password', '/lost', '/request-reset', '/password-link', '/mail-password']) {
    assert.equal(first(`'POST /reset-password', 'POST ${name}'`)['forgot'], `POST ${name}`);
    assert.equal(first(`'POST ${name}', 'POST /reset-password'`)['reset'], 'POST /reset-password');
  }
});

test('the other pages that could do it come after those, and none that could not', () => {
  const all = pagesIn(code("'GET /over', 'POST /konto', 'DELETE /konto', 'PATCH /konto', 'GET /logout', 'POST /session'"));
  const others = (r: Job): readonly (string | undefined)[] => pagesFor(r, all).others.map(named);
  assert.deepEqual(others('signUp'), ['POST /konto', 'POST /session']);
  assert.deepEqual(others('whoAmI'), ['GET /over', 'GET /logout']);
  assert.deepEqual(others('change'), ['POST /konto', 'PATCH /konto', 'POST /session']);
  assert.deepEqual(others('signOut'), ['POST /konto', 'DELETE /konto', 'PATCH /konto', 'POST /session'], 'only looking at a page signs nobody out');
  assert.deepEqual(pagesFor('signOut', all).likely.map(named), ['GET /logout'], 'unless it is called that');
});

test('the settings a program reads are found, however it reads them', () => {
  const reads = `const { PORT = '3000', DB_FILE: file } = process.env; const a = process.env.MAIL_URL ?? process.env['SITE_URL'];
    env.PORT; environment.NOT_ONE;`;
  assert.deepEqual(settingsOf(code(reads)), ['DB_FILE', 'MAIL_URL', 'PORT', 'SITE_URL']);
});

test('a setting gets a value for the drill, and never one that leads to something real', () => {
  const here = { port: '4000', home: 'https://site.example', mail: 'http://127.0.0.1:5000', folder: '/tmp/drill' }, made = 'made-up-for-the-drill-0123456789';
  const values = {
    PORT: '4000', APP_PORT: '4000', MAIL_URL: here.mail, SITE_URL: here.home, SITE_ADDRESS: here.home, APP_ORIGIN: here.home, SHOP_API_URL: here.home,
    DATABASE_URL: 'file:/tmp/drill/data.db', DB_FILE: '/tmp/drill/db_file', DB: '/tmp/drill/db', UPLOAD_DIR: '/tmp/drill', LOG_PATH: '/tmp/drill/log_path',
    SESSION_SECRET: made, STRIPE_KEY: made, PAYMENT_ENDPOINT: 'http://127.0.0.1:9', NODE_ENV: null, REPORT: null,
    PATH: null, HOME: null, TMPDIR: null,
  };
  assert.deepEqual(Object.fromEntries(Object.keys(values).map((n) => [n, valueFor(n, here)])), values);
});

test('a database that says itself what time it is, and that the drill cannot change, is known by the code', () => {
  const sees = (...texts: readonly string[]): boolean => asksElsewhere(texts.map((text, i): [string, string] => [`${i}.ts`, text]));
  const old = "db.prepare('delete from links where ends < CURRENT_TIMESTAMP')";
  const its = [old, "sql`select datetime('now', '-1 hour')`", 'ends: integer().default(sql`(unixepoch())`)'];
  assert.deepEqual(its.map((text) => sees('import x;', text)), [true, true, true]);
  const moved = [["import Database from 'better-sqlite3'", old], [old, 'import { DatabaseSync } from "node:sqlite"'], ['const ends = Date.now() + DAY;']];
  assert.deepEqual(moved.map((texts) => sees(...texts)), [false, false, false]);
});

test('the file that starts a program is found by its name', () => {
  const waits = 'app.listen(PORT);';
  assert.equal(mainOf([['src/pages.js', waits], ['lib/index.js', 'export {}'], ['src/server.mjs', waits], ['src/main.ts', waits]]), 'node src/server.mjs');
  assert.equal(mainOf([['src/main.ts', 'serve({ fetch, port });']]), 'node src/main.ts');
  assert.equal(mainOf([['src/observer.js', waits], ['index.html', waits], ['index.js', 'listen']]), undefined);
});

test('the names tell where a visitor leaves something, and where its owner is shown it', () => {
  const kept = (text: string): readonly (string | undefined)[] => { const k = keptIn(pagesIn(code(text))); return [k?.left.path, k?.shown.path]; };
  assert.deepEqual(kept("'POST /orders', 'GET /orders', 'GET /me/orders'"), ['/orders', '/me/orders'], 'their own list goes first');
  assert.deepEqual(kept("'POST /hello', 'POST /book', 'GET /bookings/:nr', 'GET /bookings'"), ['/book', '/bookings']);
  assert.deepEqual(kept("'POST /hello', 'GET /orders'"), [undefined, undefined]);
});

test('what the tests send is taken as it stands, and only when nothing in it must be worked out', () => {
  const tests = `const order = { email: 'sam@example.com', cakes: [{ id: "lemon", n: 2 }], note: 'no {nuts}', gift: true };
    send({ email, name: 'Sam' }); send({ email: 'a@example.com', at: now() }); send({ email: 'x@example.com', password: 'Tart 4 all!', phone: '1' });
    send({ email: 'sam@example.com',\n  cakes: [] }); send({ email: 'sam@example.com', cakes: [] }); ({ email: 'open@example.com'`;
  assert.deepEqual(samplesIn(code(tests), false), [
    "{ email: 'sam@example.com', cakes: [{ id: \"lemon\", n: 2 }], note: 'no {nuts}', gift: true }", "{ email: 'sam@example.com', cakes: [] }"]);
  assert.deepEqual(samplesIn(code(tests), true), ["{ email: 'x@example.com', password: 'Tart 4 all!', phone: '1' }"]);
});
