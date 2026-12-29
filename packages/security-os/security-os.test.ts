// SPDX-License-Identifier: MIT
// What the checks must leave alone, how the supply chain is read, the Rule of Two while a program runs, and the command itself.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../../test-support/support.ts';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-security.ts';
import type { Component } from './index.ts';
import {
  auditRepo,
  checkPromptTaint,
  checkSupplyChain,
  checkUnguardedRoutes,
  checkWebhookSignatures,
  compareVersions,
  createTurn,
  cvss3,
  DOMAINS,
  matchFeed,
  permissive,
  readFeed,
  readLock,
  repoOf,
  toCycloneDx,
} from './index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const found = (files: Readonly<Record<string, string>>): readonly unknown[] => auditRepo(repoOf(files)).findings;

describe('what is right stays quiet', () => {
  it('a client that calls an address is no server', () => {
    const all = repoOf({
      'src/client.ts': "await api.post('/orders', order);\naxios.delete('/orders/1');\nconst keys = { 'POST /orders': (id = '') => key(id) };\n",
    });
    assert.deepEqual(checkUnguardedRoutes(all), { check: 'unguarded-routes', seen: 0, findings: [] });
  });
  it('doors that have to be open: health, sign-in, public', () => {
    assert.deepEqual(
      found({
        'src/app.ts':
          "const app = new Hono();\napp.post('/login', signIn);\napp.post('/api/auth/sign-up', join)" +
          ";\napp.all('/health', up);\napp.post('/public/quote', quote);\n",
      }),
      [],
    );
  });
  it('and names that only look like them are not', () => {
    const all = repoOf({
      'src/app.ts': "const app = new Hono();\napp.post('/login-as', be);\napp.post('/users/:id/status', set);\napp.post('/publications', add);\n",
    });
    assert.deepEqual(
      checkUnguardedRoutes(all).findings.map((f) => f.line),
      [2, 3, 4],
    );
  });
  it('a guard in the function that makes the app, and one that a helper puts on it', () => {
    assert.deepEqual(
      found({
        'app.ts': "export function createApp() {\n  const app = new Hono();\n  app.use('*', requireAuth);\n  return app;\n}\n",
        'orders.ts': "export function addOrders(app: Hono) {\n  app.post('/orders', (c) => save(c));\n}\n",
        'main.ts': "import { createApp } from './app.ts';\nimport { addOrders } from './orders.ts';\nconst app = createApp();\naddOrders(app);\n",
      }),
      [],
    );
  });
  it('a Next.js middleware counts for what its matcher names, and for nothing else', () => {
    const files = (matcher: string) =>
      repoOf({
        'middleware.ts':
          `export async function middleware(req) {\n  const session = await getSession(req);\n  if (!session) return` +
          ` Response.redirect('/login');\n}\nexport const config = { matcher: ['${matcher}'] };\n`,
        'app/api/orders/route.ts': 'export async function POST(req) { return save(await req.json()); }\n',
      });
    assert.equal(checkUnguardedRoutes(files('/api/:path*')).findings.length, 0);
    assert.equal(checkUnguardedRoutes(files('/((?!api|_next).*)')).findings.length, 1);
  });
  it('a webhook checked by the library of whoever sends it, or in a helper of ours', () => {
    assert.deepEqual(
      found({
        'src/a.ts':
          "app.post('/webhook', async (req, res) => { const event = stripe.webhooks.constructEvent(req.rawBody," +
          " req.headers['stripe-signature'], key); await take(event); });\n",
      }),
      [],
    );
    const helper =
      "export function assertSignature(raw, given) {\n  const want = createHmac('sha256'," +
      " KEY).update(raw).digest();\n  if (!timingSafeEqual(want, given)) throw new Error('no');\n}\n";
    const hook =
      "import { assertSignature } from './sig.ts';\napp.post('/hooks/git', async (req, res) => {\n " +
      " assertSignature(req.rawBody, req.headers['x-sig']);\n  await doOnce(store, req.headers['x-delivery'], ()" +
      ' => take(req.rawBody));\n});\n';
    const seen = checkWebhookSignatures(repoOf({ 'src/sig.ts': helper, 'src/b.ts': hook }));
    assert.deepEqual([seen.seen, seen.findings], [1, []]);
  });
  it('a comment, a text, or a test that shows the mistake is no mistake', () => {
    const bad = "app.post('/orders', (req, res) => save(req.body));\nconst key = process.env.JWT_SECRET || 'dev';\nconsole.log(user.email);\n";
    assert.deepEqual(
      found({
        'src/a.ts': bad
          .split('\n')
          .map((l) => `// ${l}`)
          .join('\n'),
        'src/b.ts': `export const example = ${JSON.stringify(bad)};\n`,
        'src/c.test.ts': bad,
      }),
      [],
    );
  });
  it('cookies that are taken away, that scripts must read, and flags that depend on the place', () => {
    assert.deepEqual(
      found({
        'src/a.ts':
          "res.cookie('session', '', { maxAge: 0 });\nres.cookie('csrf_token', t, { secure: true, sameSite: 'lax' });\n" +
          "const base = { httpOnly: true, sameSite: 'lax' };\nres.cookie('session', id, { ...base, secure: isProd });\n",
      }),
      [],
    );
  });
  it('personal data that is counted, masked or only asked about', () => {
    assert.deepEqual(
      found({ 'src/a.ts': "logger.info(maskEmail(user.email), hash(user.ssn), user.email ? 'has one' : 'none', server.address(), row.phone);\n" }),
      [],
    );
  });
  it('a model that reads strangers but holds nothing private, and one that sends nothing', () => {
    const seen = checkPromptTaint(
      repoOf({
        'src/a.ts': 'export async function sum(email) {\n  const out = await callModel(email.body);\n  await sendEmail({ to, text: out });\n}\n',
        'src/b.ts':
          'export async function why(req, db) {\n  const customer = await db.customers.find(1);\n  return callModel(req.body.text + customer.name);\n}\n',
      }),
    );
    assert.deepEqual([seen.seen, seen.findings], [2, []]);
  });
});

describe("strangers' text is followed to where it does harm", () => {
  const send = (body: string): readonly number[] =>
    checkPromptTaint(repoOf({ 'src/a.ts': `export async function run(email, db) {\n${body}\n}\n` })).findings.map((f) => f.line);
  it('through names, lists and loops', () => {
    assert.deepEqual(
      send(
        'const { body } = await readInbox();\nconst customer = await db.customers.find(1);\nconst messages = []' +
          ";\nmessages.push({ role: 'user', content: body });\n" +
          'messages.push({ role: "system", content: customer.notes });\nconst out = await client.messages.create({' +
          ' messages });\nfor (const part of out.content) {\n  await sendMessage(part.text);\n}',
      ),
      [9],
    );
  });
  it('a fence around something else, or an approval that came before, helps nobody', () => {
    const rest = 'const customer = await db.customers.find(1);\nconst out = await callModel(email.body + customer.name);\n';
    assert.deepEqual(send(`const x = fence(other, nonce);\n${rest}await sendEmail(out);`), [5]);
    assert.deepEqual(send(`await requireApproval(x);\n${rest}await sendEmail(out);`), [5]);
    assert.deepEqual(send(`${rest}await requireApproval(out);\nawait sendEmail(out);`), []);
  });
  it('a fence does not make it safe to run what the model wrote', () => {
    assert.deepEqual(send('const out = await callModel(fence([{ text: email.body }], nonce));\nexecSync(out);'), [3]);
  });
});

describe('the Rule of Two while a program runs', () => {
  const mail = { name: 'send', payload: { to: 'a', amount: 1 } };
  it('two of three go through; with all three, a person has to say yes to exactly this, once', () => {
    const turn = createTurn(['send']);
    turn.read('stranger', 'inbox');
    assert.deepEqual(turn.act(mail), { ok: true });
    turn.read('private', 'customers');
    assert.deepEqual(turn.act(mail), { ok: false, why: 'needs-a-person', held: ['stranger: inbox', 'private: customers'] });
    turn.approve({ name: 'send', payload: { amount: 1, to: 'a' } }, 'Ann');
    assert.equal(turn.act({ name: 'send', payload: { to: 'a', amount: 2 } }).ok, false, 'another amount');
    assert.equal(turn.act(mail).ok, true, 'the same, whatever the order of its fields');
    assert.equal(turn.act(mail).ok, false, 'a yes counts once');
  });
  it('refuses what it does not know: an action, a kind of input, a nameless yes, a payload that JSON would change', () => {
    const turn = createTurn(['send']);
    assert.deepEqual(turn.act({ name: 'refund', payload: {} }), { ok: false, why: 'not-allowed', held: [] });
    assert.throws(() => turn.approve(mail, ' '), /name of a person/);
    assert.throws(() => turn.approve({ name: 'send', payload: new Date(0) }, 'Ann'), /plain data/);
    turn.read('stranger', 'a');
    turn.read('private', 'b');
    for (const payload of [new Date(0), undefined, Number.NaN])
      assert.deepEqual(turn.act({ name: 'send', payload }), { ok: false, why: 'unreadable', held: ['stranger: a', 'private: b'] });
    assert.throws(() => Reflect.apply(turn.read, turn, ['web', 'x']), /unknown kind/);
  });
});

const PNPM9 = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@a/one':
        specifier: ^1.0.0
        version: 1.0.0(two@2.0.0)
    devDependencies:
      tool:
        specifier: ^3.0.0
        version: 3.0.0

packages:

  '@a/one@1.0.0':
    resolution: {integrity: sha512-AAAA}
    peerDependencies:
      two: '*'

  two@2.0.0:
    resolution: {integrity: sha512-BBBB}

  tool@3.0.0:
    resolution: {integrity: sha512-CCCC}

snapshots:

  '@a/one@1.0.0(two@2.0.0)':
    dependencies:
      two: 2.0.0

  two@2.0.0: {}

  tool@3.0.0: {}
`;

describe('what we install', () => {
  const ships = (list: readonly Component[]): readonly string[] => list.map((c) => `${c.name}@${c.version}${c.ships ? '' : ' (dev)'}`);
  it('reads npm and pnpm lockfiles, and knows what ships', () => {
    assert.deepEqual(ships(readLock('pnpm-lock.yaml', PNPM9)), ['@a/one@1.0.0', 'tool@3.0.0 (dev)', 'two@2.0.0']);
    assert.deepEqual(
      ships(
        readLock(
          'pnpm-lock.yaml',
          "lockfileVersion: '6.0'\n\npackages:\n\n  /@a/one@1.0.0(two@2.0.0):\n    resolution: {integrity: x}\n   " +
            ' dev: false\n\n  /two@2.0.0:\n    dev: true\n',
        ),
      ),
      ['@a/one@1.0.0', 'two@2.0.0 (dev)'],
    );
    assert.deepEqual(
      ships(
        readLock(
          'pnpm-lock.yaml',
          'lockfileVersion: 5.4\n\ndependencies:\n  a: 1.0.0_b@2.0.0\n\npackages:\n\n  /a/1.0.0_b@2.0.0:\n   ' +
            ' resolution: {integrity: x}\n    dependencies:\n      b: 2.0.0\n\n  /b/2.0.0:\n    resolution:' +
            ' {integrity: y}\n\n  /c/3.0.0:\n    dev: true\n',
        ),
      ),
      ['a@1.0.0', 'b@2.0.0', 'c@3.0.0 (dev)'],
    );
    const npm = {
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/a': { version: '1.0.0', dev: true },
        'node_modules/b/node_modules/a': { version: '1.0.0' },
        'node_modules/own': { link: true },
        'packages/own': { version: '1.0.0' },
      },
    };
    assert.deepEqual(ships(readLock('package-lock.json', JSON.stringify(npm))), ['a@1.0.0'], 'once, and it ships when any copy does');
    assert.deepEqual(
      ships(
        readLock(
          'package-lock.json',
          JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0', dev: true } } } } }),
        ),
      ),
      ['a@1.0.0', 'b@2.0.0 (dev)'],
    );
  });
  it('refuses a lockfile it cannot read, for an empty list looks like a clean one', () => {
    for (const [path, raw] of [
      ['package-lock.json', '{}'],
      ['package-lock.json', '[]'],
      ['pnpm-lock.yaml', 'hello: 1'],
      ['package-lock.json', '{"packages":{"node_modules/a":{}}}'],
    ] as const)
      assert.throws(() => readLock(path, raw), Error, raw);
  });
  it('takes a licence apart', () => {
    for (const ok of [
      'MIT',
      'Apache-2.0',
      '(MIT OR GPL-3.0-only)',
      'MIT AND ISC',
      'Apache-2.0 WITH LLVM-exception',
      '(BSD-3-Clause AND (MIT OR SSPL-1.0))',
    ])
      assert.equal(permissive(ok), true, ok);
    for (const no of [
      'GPL-3.0-only',
      'LGPL-2.1-or-later',
      'AGPL-3.0',
      'SSPL-1.0',
      'BUSL-1.1',
      'FSL-1.1-MIT',
      'MIT AND GPL-2.0-only',
      '',
      'SEE LICENSE IN x',
      '(MIT',
      'MIT ISC',
      'UNLICENSED',
      'MPL-2.0',
    ])
      assert.equal(permissive(no), false, no);
  });
  it('writes CycloneDX 1.5, the same bytes every time', () => {
    const list = readLock('pnpm-lock.yaml', PNPM9),
      bom = toCycloneDx(list, { name: 'shop', version: '1.0.0' });
    assert.deepEqual([bom['bomFormat'], bom['specVersion']], ['CycloneDX', '1.5']);
    assert.match(String(bom['serialNumber']), /^urn:uuid:[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-8[\da-f]{3}-[\da-f]{12}$/);
    const [first] = Array.isArray(bom['components']) ? bom['components'] : [];
    assert.deepEqual(first, {
      type: 'library',
      'bom-ref': 'pkg:npm/%40a/one@1.0.0',
      group: '@a',
      name: 'one',
      version: '1.0.0',
      scope: 'required',
      hashes: [{ alg: 'SHA-512', content: '000000' }],
      purl: 'pkg:npm/%40a/one@1.0.0',
    });
    assert.equal(JSON.stringify(toCycloneDx(readLock('pnpm-lock.yaml', PNPM9), { name: 'shop', version: '1.0.0' })), JSON.stringify(bom));
    assert.notEqual(toCycloneDx(list, { name: 'other', version: '1.0.0' })['serialNumber'], bom['serialNumber']);
  });
  it('orders versions as semver does', () => {
    const order = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.2.0',
      '1.10.0',
      '2.0.0',
    ];
    for (const [i, a] of order.entries())
      for (const [j, b] of order.entries()) assert.equal(Math.sign(compareVersions(a, b)), Math.sign(i - j), `${a} and ${b}`);
  });
  it('scores CVSS 3.1 as the examples of FIRST do', () => {
    assert.deepEqual(
      [
        'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
        'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N',
        'CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H',
        'CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:N/I:N/A:N',
        'CVSS:4.0/AV:N',
        'CVSS:3.1/AV:X',
      ].map(cvss3),
      [9.8, 6.1, 10, 0, null, null],
    );
  });
});

describe('known holes', () => {
  const osv = (id: string, more: Readonly<Record<string, unknown>> = {}, events: readonly unknown[] = [{ introduced: '0' }, { fixed: '1.2.4' }]) => ({
    id,
    affected: [{ package: { ecosystem: 'npm', name: 'tidy' }, ranges: [{ type: 'SEMVER', events }] }],
    ...more,
  });
  const lock = (version: string): string => JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/tidy': { version, license: 'MIT' } } });
  const rules = (version: string, feed: unknown, ...more: readonly (string | null)[]): readonly string[] =>
    checkSupplyChain(repoOf({ 'package-lock.json': lock(version) }), {
      feeds: [JSON.stringify(feed), ...more].map((raw) => ({ path: 'osv.json', raw })),
    }).findings.map((f) => f.rule);
  const high = { database_specific: { severity: 'HIGH' } },
    low = { database_specific: { severity: 'LOW' } };

  it('PLANTED: a version with a known hole fails, and the mended one passes', () => {
    assert.deepEqual([rules('1.2.3', [osv('GHSA-1', high)]), rules('1.2.4', [osv('GHSA-1', high)])], [['known-vulnerable'], []]);
  });
  it('PLANTED: what is being exploited fails, however low it was scored', () => {
    const kev = JSON.stringify({ vulnerabilities: [{ cveID: 'CVE-2026-1' }] }),
      one = [osv('GHSA-1', { ...low, aliases: ['CVE-2026-1'] })];
    assert.deepEqual([rules('1.0.0', one, kev), rules('1.0.0', one)], [['known-exploited'], []]);
  });
  it('PLANTED: a list that is missing, broken or empty fails', () => {
    for (const feeds of [[null], ['{'], ['{}'], ['']]) {
      assert.deepEqual(
        checkSupplyChain(repoOf({ 'package-lock.json': lock('1.0.0') }), { feeds: feeds.map((raw) => ({ path: 'osv.json', raw })) }).findings.map(
          (f) => f.rule,
        ),
        ['advisory-feed-unreadable'],
        String(feeds[0]),
      );
    }
  });
  it('a severity nobody gave counts as the worst, malware always does, and what was withdrawn does not count', () => {
    assert.deepEqual(rules('1.0.0', [osv('GHSA-1')]), ['known-vulnerable']);
    assert.deepEqual(rules('1.0.0', [osv('MAL-1', low)]), ['known-vulnerable']);
    assert.deepEqual(rules('1.0.0', [osv('GHSA-1', { ...high, withdrawn: '2026-01-01T00:00:00Z' })]), []);
  });
  it("follows OSV's ranges, and names the version that mends it", () => {
    const events = [{ introduced: '1.0.0' }, { fixed: '1.2.0' }, { introduced: '2.0.0' }, { last_affected: '2.1.0' }],
      feed = readFeed(JSON.stringify({ vulns: [osv('GHSA-1', high, events)] }));
    const at = (version: string) => matchFeed([{ name: 'tidy', version, license: null, integrity: null, ships: true }], feed).map((h) => h.fixed);
    assert.deepEqual(
      ['0.9.0', '1.0.0', '1.1.9', '1.2.0-rc.1', '1.2.0', '2.0.0', '2.1.0', '2.1.1'].map((v) => at(v).length),
      [0, 1, 1, 1, 0, 1, 1, 0],
    );
    assert.deepEqual([at('1.0.0'), at('2.0.0')], [['1.2.0'], [null]]);
    assert.equal(readFeed(`${JSON.stringify(osv('A'))}\n${JSON.stringify(osv('B'))}\n`).advisories.length, 2, 'one record a line');
  });
});

describe('the scorecard', () => {
  it('has twelve areas, and every control points at a file that is there', () => {
    assert.equal(DOMAINS.length, 12);
    const all = DOMAINS.flatMap((d) => d.controls);
    assert.equal(new Set(all.map((c) => c.id)).size, all.length);
    assert.deepEqual(
      all.filter((c) => !existsSync(join(ROOT, c.by))).map((c) => c.by),
      [],
    );
  });
  it('never calls passed what it did not see', () => {
    const card = auditRepo(repoOf({ 'README.md': 'hello' })),
      controls = card.domains.flatMap((d) => d.controls);
    assert.equal(card.ok, true);
    assert.deepEqual(
      controls.filter((c) => c.status === 'passed'),
      [],
    );
    assert.equal(controls.find((c) => c.id === 'known-holes')?.status, 'not-run', 'nobody gave it a list');
    assert.equal(controls.find((c) => c.id === 'pay-drill')?.status, 'not-run');
  });
});

describe('siso security', () => {
  const run = (...argv: readonly string[]): { readonly exit: number; readonly out: string } => {
    let out = '';
    const exit = main(argv, (s) => {
      out += s;
    });
    return { exit, out };
  };
  it('exits 0, 1 and 2, prints JSON and writes the list of packages', (t) => {
    const dir = makeTmp(t, 'siso-security'),
      src = join(dir, 'src');
    mkdirSync(src);
    writeFileSync(join(dir, 'package.json'), '{"name":"shop","version":"2.0.0"}');
    writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{},"node_modules/a":{"version":"1.0.0","license":"ISC"}}}');
    writeFileSync(join(src, 'app.ts'), "const app = new Hono();\napp.post('/orders', requireAuth, (c) => save(c));\n");
    assert.equal(run(dir).exit, 0);
    writeFileSync(join(src, 'app.ts'), "const app = new Hono();\napp.post('/orders', (c) => save(c));\n");
    const bad = run(dir);
    assert.equal(bad.exit, 1);
    assert.match(bad.out, /^src\/app\.ts:2 unguarded-route$/m);
    assert.match(bad.out, /^FAIL 1 finding\(s\)/m);
    const card = parseJson(run(dir, '--json').out);
    assert.ok(isRecord(card) && card['schema'] === 'siso.security-scorecard/1' && card['ok'] === false && card['tokens'] === 0);
    const bom = parseJson(run('sbom', dir).out);
    assert.ok(
      isRecord(bom) && isRecord(bom['metadata']) && isRecord(bom['metadata']['component']) && bom['metadata']['component']['name'] === 'shop',
    );
    assert.match(run(dir, '--advisories', join(dir, 'none.json')).out, /advisory-feed-unreadable/);
  });
  it('says 2 when it cannot tell', (t) => {
    const dir = makeTmp(t, 'siso-security-none');
    for (const argv of [[join(dir, 'none')], ['--what'], [dir, '--fail-at', 'some'], ['sbom', dir], [dir, dir]])
      assert.equal(run(...argv).exit, 2, argv.join(' '));
  });
});
