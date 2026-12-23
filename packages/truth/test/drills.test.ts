import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';
import { DRILLS, drills, sees } from '../drills.ts';

const EXAMPLES = join(import.meta.dirname, '../fixtures');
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
async function ask(dir: string): Promise<{ readonly code: number; readonly said: string }> {
  const lines: string[] = [];
  return { code: await drills(dir, (l) => { lines.push(l); }), said: lines.join('\n') };
}
/** The command itself, as `npm test` runs it. */
const run = (dir: string, fault = ''): SpawnSyncReturns<string> => spawnSync(
  process.execPath, [join(EXAMPLES, '../bin/siso-drills.ts'), dir], { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH'], FAULT: fault } });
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
/** What the shared check of a pull request runs. */
const since = (dir: string, base: string): readonly [number | null, string] => {
  const r = spawnSync(process.execPath, [join(EXAMPLES, '../bin/siso-drills.ts'), '.', '--since', base],
    { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: dir } });
  return [r.status, r.stdout + r.stderr];
};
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
    assert.deepEqual(await ask(repo(t, { 'src/a.js': 'export const a = 1;\n' })), { code: 0, said: 'drills: nothing left to do' });
  });
  test('that keeps passwords is tried as it is: nobody writes anything down, and no file is left in it', (t) => {
    const dir = repo(t, { 'package.json': '{"scripts":{"start":"node src/server.mjs"}}', 'src/server.mjs': SERVER }), good = run(dir);
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, new RegExp('^sign-in: src/server\\.mjs:1 keeps passwords, so this starts the program and tries to get in without one\\. '
      + 'It uses POST /signup makes an account, POST /login signs in, POST /logout signs out, GET /me says who is signed in, POST /password changes the '
      + 'password with old and password, POST /forgot mails a link, POST /reset takes the link with password, POST /orders takes something from a '
      + 'visitor, GET /orders shows it to them\\n'));
    assert.match(good.stdout, /\nsign-in-drill: all 24 right\ndrills: nothing left to do\n$/);
    writeFileSync(join(dir, 'src/server.mjs'), SERVER.replace('mail })', "mail }, 'bare-cookie')"));
    const bad = run(dir);
    assert.deepEqual([bad.status, bad.stdout.match(/^WRONG {2}.*?:/gm)], [1, ['WRONG  the cookie:']]);
    assert.match(bad.stdout, new RegExp('\\n {9}asked {5}GET /me answers 200 [^\\n]+\\n {9}mend it {3}Send it with [^\\n]+\\nsign-in-drill: 1 of 24 wrong\\n'
      + 'OWASP asks this of every site that keeps passwords [^\\n]+\\ndrills: red until the program does these right: the cookie\\. '
      + 'Mend them all, and run this again\\n$'));
    assert.ok(!existsSync(join(dir, 'drills')));
  });
  test('may say what is different about its program, but not that a thing which is wrong belongs there', (t) => {
    const without = SERVER.replace("'POST /signup', ", "'POST /start', ");
    const dir = repo(t, { 'src/server.mjs': without }), blind = run(dir), file = join(dir, 'drills/sign-in.mjs');
    assert.equal(blind.status, 1);
    assert.match(blind.stdout, /\n {9}but it is no page was found that makes an account\. The code has POST \/start, POST \/login, /);
    assert.match(blind.stdout, /\n {9}mend it {3}[^\n]+\/drills\/sign-in\.mjs: export default \{ signUp: /);
    mkdirSync(dirname(file));
    writeFileSync(file, "export default { signUp: (ask, who) => ask('POST', '/signup', who) };\n");
    assert.match(run(dir).stdout, /\nsign-in-drill: all 24 right\n/);
    writeFileSync(join(dir, 'src/server.mjs'), without.replace('mail })', "mail }, 'bare-cookie')"));
    writeFileSync(file, "export default { signUp: (ask, who) => ask('POST', '/signup', who), elsewhere: { 'the cookie': 'as the product wants it' } };\n");
    assert.match(run(dir).stdout, /\nWRONG {2}the cookie: /);
  });
  test('that takes payments hears that nobody tries it, and is not red for what it cannot mend', async (t) => {
    const dir = repo(t, { 'src/pay.js': STRIPE }), { code, said } = await ask(dir);
    assert.deepEqual([code, said.split('\n')], [0, [
      'pay: src/pay.js:1 takes payments, and nothing here pays, fails to pay and asks for the money back. See `siso pay-drill`',
      'drills: nothing left to do']]);
    assert.ok(!existsSync(join(dir, 'drills')));
  });
  test('that takes a request once hears that nobody sends it one twice', async (t) => {
    const { code, said } = await ask(repo(t, { 'src/api.js': "const key = request.headers['idempotency-key'];\n" }));
    assert.deepEqual([code, said.split('\n')], [0, [
      'repeat: src/api.js:1 takes a request once, and nothing here sends one twice. See `siso repeat-drill`', 'drills: nothing left to do']]);
  });
  test('may say why it needs none, and the reason is printed; not where people sign in, and not without a reason', async (t) => {
    const why = "export const none = 'this encrypts backups; nobody signs in';\n";
    const at = (code: string, text: string): string => repo(t, { 'src/auth.js': code, 'drills/sign-in.mjs': text });
    const { code, said } = await ask(at(HASH, why));
    assert.deepEqual([code, said], [0, 'sign-in: not needed. drills/sign-in.mjs says: this encrypts backups; nobody signs in\ndrills: nothing left to do']);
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
  test('with a drill has it run on the program: green when all is right, red with one mistake', async (t) => {
    const dir = repo(t, { 'src/auth.js': HASH, 'drills/sign-in.mjs': `import site from ${JSON.stringify(join(EXAMPLES, 'sign-in-site/drill.mjs'))};
export default { ...site, start: ${JSON.stringify(`node ${join(EXAMPLES, 'sign-in-site/server.mjs')}`)} };\n` });
    const verdict = (fault: string): readonly [number | null, string | undefined] => {
      const r = run(dir, fault);
      return [r.status, /^sign-in-drill: .*/m.exec(r.stdout)?.[0]];
    };
    assert.deepEqual(verdict(''), [0, 'sign-in-drill: all 24 right']);
    assert.deepEqual(verdict('bare-cookie'), [1, 'sign-in-drill: 1 of 24 wrong']);
  });
  test('that only hashes passwords for something else is told so, and is not red', (t) => {
    const client = "import { pbkdf2Sync } from 'node:crypto';\nexport const enter = (password, salt) => pbkdf2Sync(password, salt, 4096, 32, 'sha256');\n";
    const lib = run(repo(t, { 'src/pg-client.js': client }));
    assert.deepEqual([lib.status, lib.stdout.split('\n').length], [0, 3]);
    assert.match(lib.stdout, /^sign-in: src\/pg-client\.js:1 looks as if it keeps passwords, but no page is named like one where somebody signs in, /);
    assert.match(lib.stdout, /, and `npm start` stopped by itself\./);
    assert.match(lib.stdout, / If it is done here, say how in drills\/sign-in\.mjs\ndrills: nothing left to do\n$/);
    const serves = "import { createServer } from 'node:http';\ncreateServer((q, r) => { r.end('{}'); }).listen(process.env.PORT);\n";
    const pages = `${client}${serves}const P = 'POST /customers';\n`;
    const shop = run(repo(t, { 'src/server.mjs': pages }));
    assert.deepEqual([shop.status, /, but no page was found where somebody signs in\./.test(shop.stdout)], [0, true], shop.stdout);
  });
  test('that signs people in under names of its own is found out all the same', (t) => {
    const named = SERVER.replace("['POST /signup', 'POST /login'", "['POST /konto', 'POST /hinein'");
    const own = named.replace('server.on(', `const OF = { konto: 'signup', hinein: 'login' };
server.prependListener('request', (q) => { q.url = q.url.replace(/konto|hinein/, (n) => OF[n]); });
server.on(`);
    const r = run(repo(t, { 'src/server.mjs': own }));
    assert.match(r.stdout, /It uses POST \/konto makes an account, POST \/hinein signs in, /);
  });
  test('is started the way its package.json says, from wherever this runs, and a file that is gone counts for nothing', async (t) => {
    const picky = SERVER.replace('const { PORT', "if (process.argv[2] !== '--shop') throw new Error('which shop?');\nconst { PORT");
    const dir = repo(t, { 'src/server.mjs': picky, 'package.json': '{"scripts":{"start":"node src/server.mjs --shop"}}', 'src/gone.js': HASH });
    assert.equal(spawnSync('git', ['add', 'src/gone.js'], { cwd: dir }).status, 0);
    rmSync(join(dir, 'src/gone.js'));
    const { code, said } = await ask(dir);
    assert.deepEqual([code, said.split('\n').at(-1)], [0, 'drills: nothing left to do'], said);
  });
  test('may say how a part goes that cannot be found, and then that part is tried too', (t) => {
    const without = SERVER.replace("'POST /forgot', 'POST /reset', ", '');
    const dir = repo(t, { 'src/server.mjs': without });
    assert.match(run(dir).stdout, /\nnot tried {2}a forgotten password: the code names no page for it\nsign-in-drill: all 16 right, 1 not tried\n/);
    mkdirSync(join(dir, 'drills'));
    writeFileSync(join(dir, 'drills/sign-in.mjs'), `export default { forgot: {
      ask: (ask, email) => ask('POST', '/forgot', { email }), use: (ask, token, password) => ask('POST', '/reset', { token, password }) } };\n`);
    assert.match(run(dir).stdout, /\nsign-in-drill: all 24 right\ndrills: nothing left to do\n$/);
  });
  test('that says how somebody pays has that tried', (t) => {
    const example = JSON.stringify(join(EXAMPLES, 'pay-shop/drill.mjs'));
    const dir = repo(t, { 'src/pay.js': STRIPE, 'drills/pay.mjs': `export { default } from ${example};\n` });
    const good = run(dir), bad = run(dir, 'open-with-nothing');
    assert.deepEqual([good.status, bad.status], [0, 1], good.stdout + good.stderr);
    assert.match(good.stdout, /^pay-drill: all \d+ right\ndrills: nothing left to do\n$/m);
    assert.match(bad.stdout, /\ndrills: red until the program does these right: pay\. Mend them all, and run this again\n$/);
  });
  test('has a change of it tried when that touches a sign-in, and is red only for what was seen to be wrong', (t) => {
    const dir = repo(t, { 'src/server.mjs': SERVER, 'src/cake.js': 'export const cake = 1;\n' }), base = saved(dir);
    writeFileSync(join(dir, 'src/cake.js'), 'export const cake = 2;\n');
    saved(dir);
    assert.deepEqual(since(dir, base), [0, 'sign-in: this change does not touch it\ndrills: nothing left to do\n']);
    writeFileSync(join(dir, 'src/server.mjs'), SERVER.replace('mail })', "mail }, 'bare-cookie')"));
    const bad = saved(dir), [code, said] = since(dir, base);
    assert.deepEqual([code, said.split('\n').at(-2)], [1, 'drills: red until the program does these right: the cookie. Mend them all, and run this again']);
    writeFileSync(join(dir, 'src/server.mjs'), SERVER);
    saved(dir);
    assert.match(since(dir, bad).join('\n'), /^0\n[^]*\nsign-in-drill: all 24 right\ndrills: nothing left to do\n$/);
  });
  test('that takes payments is told so again when a change touches them', (t) => {
    const dir = repo(t, { 'src/pay.js': STRIPE, 'src/till.js': '' }), base = saved(dir);
    writeFileSync(join(dir, 'src/till.js'), 'export const webhook = 1;\n');
    saved(dir);
    assert.match(since(dir, base).join('\n'), /^0\npay: src\/pay\.js:1 takes payments, and nothing here pays/);
  });
  test('whose program cannot be tried there is told so on the page of the change, and is not held up', (t) => {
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
    const [code, said] = since(dir, base);
    assert.equal(code, 0);
    assert.match(said, warned('sign-in was not tried: its packages are not installed, and there is no package-lock.json'));
    assert.match(said, /\ndrills: nothing wrong was found, and nobody tried: sign-in\n$/);
    put('package-lock.json', '{}');
    saved(dir);
    assert.match(since(dir, base).join('\n'), warned('sign-in was not tried: `npm ci` failed: npm error'));
    rmSync(join(dir, 'package-lock.json'));
    assert.equal(spawnSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund'], { cwd: dir }).status, 0);
    saved(dir);
    assert.match(since(dir, base).join('\n'), /^0\n[^]*\nsign-in-drill: all 24 right\ndrills: nothing left to do\n$/, 'it installs what the program needs');
    put('src/server.mjs', needs.replace('const { PORT', "throw new Error('no database here');\nconst { PORT"));
    saved(dir);
    const [stuck, why] = since(dir, base);
    assert.equal(stuck, 0);
    assert.match(why, warned('sign-in was not tried: `node src/server.mjs` '));
    assert.equal(run(dir).status, 1, 'who asks for it alone is told that it does not start');
    assert.match(since(dir, 'nothing').join('\n'), /^0\n::warning title=siso drills::this change was not tried: cannot compare with nothing: /);
  });
  test('that is not there makes the command say so', (t) => {
    const r = spawnSync(process.execPath, [join(EXAMPLES, '../bin/siso-drills.ts'), join(makeTmp(t, 'drills'), 'gone')], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^siso drills: \S+gone is not a git repo\n$/);
  });
});

/** `siso <verb> …`, as somebody types it. */
const siso = (...args: readonly string[]): Promise<{ readonly status: number | null; readonly text: string }> => new Promise((ok) => {
  const p = spawn(process.execPath, [join(EXAMPLES, '../../../bin/siso.ts'), ...args], { cwd: join(EXAMPLES, '../../..'), env: { PATH: process.env['PATH'] } });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.setEncoding('utf8').on('data', (d) => { text += String(d); });
  p.once('close', (status) => { ok({ status, text }); });
});
test('each drill can be run alone on a file that describes a program, and says what such a file needs', async (t) => {
  for (const [verb, kind, all, needs] of [['sign-in-drill', 'site', 24, 'home and start: '], ['pay-drill', 'shop', 15, 'webhook, states '],
    ['repeat-drill', 'program', 5, 'start: ']] as const) {
    const folder = { site: 'sign-in-site', shop: 'pay-shop', program: 'repeat-site' }[kind];
    const example = join(EXAMPLES, folder, 'drill.mjs'), wrong = join(EXAMPLES, '../drills.ts');
    const [good, none, other] = await Promise.all([siso(verb, example), siso(verb), siso(verb, wrong)]);
    assert.deepEqual([good.status, good.text.split('\n').at(-2)], [0, `${verb}: all ${all} right`], good.text);
    assert.deepEqual(none, { status: 2, text: `usage: siso ${verb} <${kind} file>\nTo write one, copy ${example}\n` });
    assert.equal(other.status, 2);
    assert.ok(other.text.startsWith(`siso ${verb}: ${wrong} must export ${needs}`), other.text);
  }
  const { status, text } = await siso('drills', repo(t, { 'src/cake.js': 'export const cake = 1;\n' }));
  assert.deepEqual([status, text], [0, 'drills: nothing left to do\n']);
});
