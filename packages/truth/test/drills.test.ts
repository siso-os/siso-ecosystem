import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';
import { DRILLS, drills, drillsCli, sees } from '../drills.ts';

const EXAMPLES = join(import.meta.dirname, '../fixtures'), BEDROCK = join(EXAMPLES, '../../..');
/** Somebody's own server, with names of its own for its settings. */
const SERVER = `import { scrypt } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { site } from ${JSON.stringify(join(EXAMPLES, 'sign-in-site/site.ts'))};
const { PORT, SITE_URL: home, MAIL_URL, DB_FILE } = process.env;
const mail = (to, text) => fetch(MAIL_URL, { method: 'POST', body: 'To: ' + to + '\\n' + text }).then((r) => r.ok, () => false);
const { server, written } = site({ home, now: () => Date.now(), mail });
server.on('request', () => { writeFileSync(DB_FILE, written()); });
server.listen(Number(PORT), '127.0.0.1');
export const PAGES = ['POST /signup', 'POST /login', 'POST /logout', 'GET /me', 'POST /password', 'POST /forgot', 'POST /reset', 'POST /orders', 'GET /orders'];
`;

/** A repo with these files in it, not committed: what somebody has just written counts too. */
function repo(t: TestContext, files: Readonly<Record<string, string>>): string {
  const dir = makeTmp(t, 'drills');
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  return dir;
}
interface Said { readonly code: number | null; readonly said: string }
/** What the command says and its exit code, without a process for it. */
async function ask(...args: readonly string[]): Promise<Said> {
  const lines: string[] = [], keep = (l: string): void => { lines.push(l); };
  return { code: await drillsCli(args, keep, keep), said: lines.join('\n') };
}
/** What the shared check of a pull request runs. */
const since = (dir: string, base: string): Promise<Said> => ask(dir, '--since', base);
/** `siso <verb> …`, as somebody types it: for what the process itself must do. */
function siso(args: readonly string[], fault = ''): { readonly status: number | null; readonly text: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(BEDROCK, 'bin/siso.ts'), ...args],
    { cwd: BEDROCK, encoding: 'utf8', env: { PATH: process.env['PATH'], FAULT: fault } });
  return { status, text: stdout + stderr };
}
const joined = ({ code, said }: Said): string => `${code}\n${said}`;
/** Commits everything, as somebody who has finished something does, and gives the commit. */
function saved(dir: string): string {
  const git = (...args: readonly string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('add', '--all');
  git('commit', '-qm', 'more');
  return git('rev-parse', 'HEAD');
}
const ALL_RIGHT = /\nsign-in-drill: all 25 right\ndrills: nothing left to do$/, BARE = SERVER.replace('mail })', "mail }, 'bare-cookie')");
const HASH = "import { scrypt } from 'node:crypto';\n", STRIPE = "import Stripe from 'stripe';\n";

test('code that keeps passwords or takes payments is seen, in whatever library; tests, examples and comments are not', () => {
  const at = (name: keyof typeof DRILLS, file: string, text: string): string | null => sees([[file, text]], DRILLS[name].sign);
  assert.equal(at('sign-in', 'src/a.ts', `\n\n${HASH}`), 'src/a.ts:3');
  const kept = ["import bcrypt from 'bcryptjs';", "import { betterAuth } from 'better-auth';", "from 'better-auth/node';", 'hashlib.pbkdf2_hmac(',
    "const a = require('argon2');"];
  for (const line of kept) {
    assert.equal(at('sign-in', line.startsWith('hashlib') ? 'app.py' : 'app.js', line), `app.${line.startsWith('hashlib') ? 'py' : 'js'}:1`, line);
  }
  for (const line of [STRIPE, "const s = require('stripe')(key);", "fetch('https://api.stripe.com/v1/refunds')"])
    assert.equal(at('pay', 'pay.js', line), 'pay.js:1', line);
  assert.equal(at('pay', 'pay.py', 'import stripe'), 'pay.py:1');
  for (const aside of ['test/a.ts', 'src/a.test.ts', 'fixtures/a.js', 'docs/a.js', 'packages/x/tests/a.mjs', 'types.d.ts', 'README.md'])
    assert.equal(at('sign-in', aside, HASH), null, aside);
  assert.equal(at('sign-in', 'src/a.ts', '// scrypt would be better\nconst x = 1;\n'), null);
  assert.equal(at('pay', 'src/a.ts', "const stripes = 'stripes';"), null);
  assert.equal(at('sign-in', 'src/a.js', "const passport = require('passport');"), 'src/a.js:1');
  assert.equal(at('sign-in', 'src/a.js', "const picture = { travel: 'passport' };"), null, 'what somebody travels with is no sign-in');
});

describe('a repo', { concurrency: true }, () => {
  test('that needs no drill is green', async (t) => {
    assert.deepEqual(await ask(repo(t, { 'src/a.js': 'export const a = 1;\n' })), { code: 0, said: 'drills: no drill ran' });
  });
  test('that keeps passwords is tried as it is, started the way its package.json says, and no file is left in it', async (t) => {
    const picky = SERVER.replace('const { PORT', "if (process.argv[2] !== '--shop') throw new Error('which shop?');\nconst { PORT");
    const dir = repo(t, { 'src/server.mjs': picky, 'package.json': '{"scripts":{"start":"node src/server.mjs --shop"}}', 'src/gone.js': HASH });
    assert.equal(spawnSync('git', ['add', 'src/gone.js'], { cwd: dir }).status, 0);
    rmSync(join(dir, 'src/gone.js')); // a file that is gone counts for nothing
    const { code, said } = await ask(dir);
    assert.equal(code, 0, said);
    assert.match(said, new RegExp('^sign-in: src/server\\.mjs:1 keeps passwords, so this starts the program and tries to get in without one\\. '
      + 'It uses POST /signup makes an account, POST /login signs in, POST /logout signs out, GET /me says who is signed in, POST /password changes the '
      + 'password with old and password, POST /forgot mails a link, POST /reset takes the link with password, POST /orders takes something from a '
      + 'visitor, GET /orders shows it to them\\n'));
    assert.match(said, ALL_RIGHT);
    assert.ok(!existsSync(join(dir, 'drills')));
  });
  test('hears what to write down when a page cannot be found', async (t) => {
    const { code, said } = await ask(repo(t, { 'src/server.mjs': SERVER.replace("'POST /signup', ", "'POST /start', ") }));
    assert.equal(code, 1);
    assert.match(said, /\n {9}but it is no page was found that makes an account\. The code has POST \/start, POST \/login, /);
    assert.match(said, /\n {9}mend it {3}[^\n]+\/drills\/sign-in\.mjs: export default \{ signUp: /);
  });
  test('may say how the parts go that cannot be found, and then they are tried too', async (t) => {
    const without = SERVER.replace("'POST /signup', ", "'POST /start', ").replace("'POST /forgot', 'POST /reset', ", '');
    const { said } = await ask(repo(t, { 'src/server.mjs': without, 'drills/sign-in.mjs': `export default {
      signUp: (ask, who) => ask('POST', '/signup', who), forgot: {
      ask: (ask, email) => ask('POST', '/forgot', { email }), use: (ask, token, password) => ask('POST', '/reset', { token, password }) } };\n` }));
    assert.match(said, ALL_RIGHT);
  });
  test('that takes payments hears that nobody tries it, and is not red for what it cannot mend', async (t) => {
    const dir = repo(t, { 'src/pay.js': STRIPE }), { code, said } = await ask(dir);
    assert.deepEqual([code, said.split('\n')], [0, [
      'pay: src/pay.js:1 takes payments, and nothing here pays, fails to pay and asks for the money back. See `siso pay-drill`',
      'drills: no drill ran']]);
    assert.ok(!existsSync(join(dir, 'drills')));
  });
  test('that takes a request once hears that nobody sends it one twice', async (t) => {
    const { code, said } = await ask(repo(t, { 'src/api.js': "const key = request.headers['idempotency-key'];\n" }));
    assert.deepEqual([code, said.split('\n')], [0, [
      'repeat: src/api.js:1 takes a request once, and nothing here sends one twice. See `siso repeat-drill`', 'drills: no drill ran']]);
  });
  test('may say why it needs none, and the reason is printed; not where people sign in, and not without a reason', async (t) => {
    const why = "export const none = 'this encrypts backups; nobody signs in';\n";
    const at = (code: string, text: string): string => repo(t, { 'src/auth.js': code, 'drills/sign-in.mjs': text });
    const { code, said } = await ask(at(HASH, why));
    assert.deepEqual([code, said], [0, 'sign-in: not needed. drills/sign-in.mjs says: this encrypts backups; nobody signs in\ndrills: no drill ran']);
    const untrue = await ask(at(`${HASH}app.post('/login', enter);\n`, why));
    assert.equal(untrue.code, 1);
    assert.match(untrue.said, /^sign-in: drills\/sign-in\.mjs says that nobody needs it, but src\/auth\.js:2 does\./);
    const bare = await ask(at(HASH, "export const none = ' ';\n"));
    assert.equal(bare.code, 1);
    assert.match(bare.said, /\nWRONG {2}it starts: [^\n]+\n {9}should be it answers\n {9}but it is `npm start` stopped by itself\n/);
    assert.match(bare.said, /\n {9}mend it {3}Mend the program, or say in \S+\/drills\/sign-in\.mjs: how it starts: export default /);
  });
  test('outside git is said, and not called right', async (t) => {
    await assert.rejects(drills(join(makeTmp(t, 'drills'), 'gone'), () => undefined), /is not a git repo/);
  });
  test('that is not there makes the command say so', async (t) => {
    const gone = join(makeTmp(t, 'drills'), 'gone');
    assert.deepEqual(await ask(gone), { code: 2, said: `siso drills: ${gone} is not a git repo` });
  });
  test('may say all of it, but not that a thing which is wrong belongs there', async (t) => {
    const start = `FAULT=bare-cookie node ${join(EXAMPLES, 'sign-in-site/server.mjs')}`;
    const own = `import site from ${JSON.stringify(join(EXAMPLES, 'sign-in-site/drill.mjs'))};
export default { ...site, start: ${JSON.stringify(start)}, elsewhere: { 'the cookie': 'as the product wants it' } };\n`;
    const { code, said } = await ask(repo(t, { 'src/auth.js': HASH, 'drills/sign-in.mjs': own }));
    assert.deepEqual([code, /^sign-in-drill: .*/m.exec(said)?.[0]], [1, 'sign-in-drill: 1 of 25 wrong']);
    assert.match(said, /\nWRONG {2}the cookie: /);
  });
  test('that only hashes passwords for something else is told so, and is not red', async (t) => {
    const client = "import { pbkdf2Sync } from 'node:crypto';\nexport const enter = (password, salt) => pbkdf2Sync(password, salt, 4096, 32, 'sha256');\n";
    const lib = await ask(repo(t, { 'src/pg-client.js': client }));
    assert.deepEqual([lib.code, lib.said.split('\n').length], [0, 2]);
    assert.match(lib.said, /^sign-in: src\/pg-client\.js:1 looks as if it keeps passwords, but no page is named like one where somebody signs in, /);
    assert.match(lib.said, /, and `npm start` stopped by itself\./);
    assert.match(lib.said, / If it is done here, say how in drills\/sign-in\.mjs\ndrills: no drill ran$/);
    const serves = "import { createServer } from 'node:http';\ncreateServer((q, r) => { r.end('{}'); }).listen(process.env.PORT);\n";
    const pages = `${client}${serves}const P = 'POST /customers';\n`;
    const shop = await ask(repo(t, { 'src/server.mjs': pages }));
    assert.deepEqual([shop.code, /, but no page was found where somebody signs in\./.test(shop.said)], [0, true], shop.said);
  });
  test('that signs people in under names of its own is found out all the same, and what it does not have is not tried', async (t) => {
    const named = SERVER.replace("['POST /signup', 'POST /login'", "['POST /konto', 'POST /hinein'").replace("'POST /forgot', 'POST /reset', ", '');
    const own = named.replace('server.on(', `const OF = { konto: 'signup', hinein: 'login' };
server.prependListener('request', (q) => { q.url = q.url.replace(/konto|hinein/, (n) => OF[n]); });
server.on(`);
    const { said } = await ask(repo(t, { 'src/server.mjs': own }));
    assert.match(said, /It uses POST \/konto makes an account, POST \/hinein signs in, /);
    assert.match(said, /\nnot tried {2}a forgotten password: the code names no page for it\nsign-in-drill: all 17 right, 1 not tried\n/);
  });
  test('has a change of it tried when that touches a sign-in, and is red only for what was seen to be wrong', async (t) => {
    const dir = repo(t, { 'src/server.mjs': SERVER, 'src/cake.js': 'export const cake = 1;\n' }), base = saved(dir);
    writeFileSync(join(dir, 'src/cake.js'), 'export const cake = 2;\n');
    saved(dir);
    assert.deepEqual(await since(dir, base), { code: 0, said: 'sign-in: this change does not touch it\ndrills: no drill ran' });
    writeFileSync(join(dir, 'src/server.mjs'), BARE);
    saved(dir);
    const { code, said } = await since(dir, base);
    assert.deepEqual([code, said.match(/^WRONG {2}.*?:/gm)], [1, ['WRONG  the cookie:']]);
    assert.match(said, new RegExp('\\n {9}asked {5}GET /me answers 200 [^\\n]+\\n {9}mend it {3}Send it with [^\\n]+\\nsign-in-drill: 1 of 25 wrong\\n'
      + 'OWASP asks this of every site that keeps passwords [^\\n]+\\ndrills: red until the program does these right: the cookie\\. '
      + 'Mend them all, and run this again$'));
  });
  test('that takes payments is told so again when a change touches them', async (t) => {
    const dir = repo(t, { 'src/pay.js': STRIPE, 'src/till.js': '' }), base = saved(dir);
    writeFileSync(join(dir, 'src/till.js'), 'export const webhook = 1;\n');
    saved(dir);
    assert.match(joined(await since(dir, base)), /^0\npay: src\/pay\.js:1 takes payments, and nothing here pays/);
  });
  test('that keeps plain-text passwords without a hashing library, or leaks orders by URL, is still drilled and caught', async (t) => {
    const plain = `import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const users = new Map(), sessions = new Map(), orders = [];
createServer((q, r) => {
  let b = '';
  q.on('data', (d) => { b += d; }).on('end', () => {
    const u = new URL(q.url, 'http://x'), j = b ? JSON.parse(b) : {}, sid = /sid=([^;]+)/.exec(q.headers.cookie || '')?.[1];
    const send = (c, o) => { r.writeHead(c, { 'content-type': 'application/json' }).end(JSON.stringify(o)); };
    if (q.method === 'POST' && u.pathname === '/signup') {
      users.set(j.email, j.password);
      writeFileSync(process.env.DB_FILE, JSON.stringify([...users]));
      return send(200, {});
    }
    if (q.method === 'POST' && u.pathname === '/login') {
      if (users.get(j.email) !== j.password) return send(401, {});
      const s = String(sessions.size + 1);
      sessions.set(s, j.email);
      r.setHeader('set-cookie', 'sid=' + s + '; HttpOnly');
      return send(200, {});
    }
    if (q.method === 'POST' && u.pathname === '/logout') { sessions.delete(sid); return send(200, {}); }
    if (q.method === 'GET' && u.pathname === '/me') return sessions.has(sid) ? send(200, { email: sessions.get(sid) }) : send(401, {});
    if (q.method === 'POST' && u.pathname === '/orders') { orders.push({ email: j.email }); return send(200, {}); }
    if (q.method === 'GET' && u.pathname === '/orders') return send(200, orders.filter((o) => o.email === u.searchParams.get('email')));
    send(404, {});
  });
}).listen(process.env.PORT);
`;
    const form = "export const form = { path: '/login', fields: ['email', 'password'] };\n";
    const [bad, client] = await Promise.all([ask(repo(t, { 'src/server.mjs': plain })), ask(repo(t, { 'src/form.js': form }))]);
    assert.equal(bad.code, 1, bad.said);
    assert.match(bad.said, /WRONG {2}how passwords are kept:/);
    assert.match(bad.said, /WRONG {2}asking for another address:/);
    assert.match(bad.said, /WRONG {2}somebody else's address:/);
    assert.equal(client.code, 0, client.said);
    assert.match(client.said, /the program did not start.*\ndrills: no drill ran$/);
  });
});

// Not together with the others: npm holds up this process, and a drill looks at how long an answer takes.
test('a repo whose program cannot be tried there is told so on the page of the change, and is not held up', async (t) => {
  const needs = SERVER.replace('const { PORT', "import { cake } from 'cake';\nconst { PORT");
  const dir = repo(t, { 'a.js': '', 'cake/index.js': 'export const cake = 1;\n' });
  const base = saved(dir), warned = (why: string): RegExp => new RegExp(`(?:^|\n)::warning title=siso drills::${why}`);
  const put = (file: string, thing: unknown): void => { writeFileSync(join(dir, file), typeof thing === 'string' ? thing : JSON.stringify(thing)); };
  mkdirSync(join(dir, 'src'));
  put('.gitignore', 'node_modules\n');
  put('src/server.mjs', needs);
  put('cake/package.json', { name: 'cake', version: '1.0.0', type: 'module', main: 'index.js' });
  put('package.json', { name: 'shop', version: '1.0.0', dependencies: { cake: 'file:cake' } });
  saved(dir);
  const { code, said } = await since(dir, base);
  assert.equal(code, 0);
  assert.match(said, warned('sign-in was not tried: its packages are not installed, and there is no package-lock.json'));
  assert.match(said, /\ndrills: nothing wrong was found, and nobody tried: sign-in$/);
  put('package-lock.json', '{}');
  saved(dir);
  assert.match(joined(await since(dir, base)), warned('sign-in was not tried: `npm ci` failed: npm error'));
  put('package-lock.json', { name: 'shop', version: '1.0.0', lockfileVersion: 3, packages: {
    '': { name: 'shop', version: '1.0.0', dependencies: { cake: 'file:cake' } }, cake: { version: '1.0.0' },
    'node_modules/cake': { resolved: 'cake', link: true } } });
  saved(dir);
  assert.match(joined(await since(dir, base)), /^0\n[^]*\nsign-in-drill: all 25 right\ndrills: nothing left to do$/, 'it installs what the program needs');
  put('src/server.mjs', needs.replace('const { PORT', "throw new Error('no database here');\nconst { PORT"));
  saved(dir);
  const { code: stuck, said: why } = await since(dir, base);
  assert.equal(stuck, 0);
  assert.match(why, warned('sign-in was not tried: `node src/server.mjs` '));
  assert.equal((await ask(dir)).code, 1, 'who asks for it alone is told that it does not start');
  assert.match(joined(await since(dir, 'nothing')), /^0\n::warning title=siso drills::this change was not tried: cannot compare with nothing: /);
});

test('each drill can be run alone on a file that describes a program, and says what such a file needs', async (t) => {
  const heard: string[] = [], real = process.stdout.write.bind(process.stdout);
  // The test runner writes bytes here, and those go on.
  const hear = (d: string | Uint8Array): boolean => { if (typeof d !== 'string') return real(d); heard.push(d); return true; };
  /** The verb without a process of its own. */
  const alone = async (name: keyof typeof DRILLS, ...args: readonly string[]): Promise<{ readonly status: number; readonly text: string }> => {
    heard.length = 0;
    const out = t.mock.method(process.stdout, 'write', hear), err = t.mock.method(process.stderr, 'write', hear);
    try { return { status: await DRILLS[name].run(args), text: heard.join('') }; } finally { out.mock.restore(); err.mock.restore(); }
  };
  for (const [name, kind, all, needs] of [['sign-in', 'site', 25, 'home and start: '], ['pay', 'shop', 15, 'webhook, states '],
    ['repeat', 'program', 5, 'start: ']] as const) {
    const folder = { site: 'sign-in-site', shop: 'pay-shop', program: 'repeat-site' }[kind], verb = `${name}-drill`;
    const example = join(EXAMPLES, folder, 'drill.mjs'), wrong = join(EXAMPLES, '../drills.ts');
    // The example of a site is started from Bedrock's own folder, so that one is typed.
    const good = name === 'sign-in' ? siso([verb, example]) : await alone(name, example), other = siso([verb, wrong]);
    assert.deepEqual([good.status, good.text.split('\n').at(-2)], [0, `${verb}: all ${all} right`], good.text);
    assert.deepEqual(await alone(name), { status: 2, text: `usage: siso ${verb} <${kind} file>\nTo write one, copy ${example}\n` });
    assert.equal(other.status, 2);
    assert.ok(other.text.startsWith(`siso ${verb}: ${wrong} must export ${needs}`), other.text);
  }
});
/** A repo whose own file for a drill is the example of it. */
const own = (t: TestContext, code: string, name: 'pay' | 'repeat', folder: string): string => repo(t, { 'src/a.js': code,
  [`drills/${name}.mjs`]: `export { default } from ${JSON.stringify(join(EXAMPLES, folder, 'drill.mjs'))};\n` });
test('the command itself runs a drill of your own on the program, and exits 0 when all is right', (t) => {
  const { status, text } = siso(['drills', own(t, "const key = request.headers['idempotency-key'];\n", 'repeat', 'repeat-site')]);
  assert.equal(status, 0, text);
  assert.match(text, /^repeat-drill: all \d+ right\ndrills: nothing left to do\n$/m);
});
test('the command itself exits 1 when a drill of your own finds something wrong', (t) => {
  const { status, text } = siso(['drills', own(t, STRIPE, 'pay', 'pay-shop')], 'open-with-nothing');
  assert.equal(status, 1, text);
  assert.match(text, /\ndrills: red until the program does these right: pay\. Mend them all, and run this again\n$/);
});
