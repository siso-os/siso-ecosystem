// SPDX-License-Identifier: MIT
// Every rule is shown a program that is right and one with the bug planted in it. The right one gives nothing at all, from any
// check; the planted one gives exactly that rule. A rule without a planted bug fails the last test here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditRepo, DOMAINS, repoOf } from './index.ts';

type Files = Readonly<Record<string, string>>;
interface Plant {
  readonly rule: string;
  readonly what: string;
  readonly clean: Files;
  readonly planted: Files;
  readonly line?: number;
}

/** One file, right and wrong: the wrong one is the right one with `from` turned into `to`. */
function swap(rule: string, what: string, file: string, clean: string, ...changes: readonly (readonly [string, string])[]): Plant {
  let planted = clean;
  for (const [from, to] of changes) {
    assert.ok(planted.includes(from), `${what}: the bug has nowhere to go`);
    planted = planted.replace(from, to);
  }
  return { rule, what, clean: { [file]: clean }, planted: { [file]: planted } };
}

const HONO = `import { Hono } from 'hono';
const app = new Hono();
app.post('/orders', requireSession, async (c) => c.json(await save(await c.req.json())));
`;
const EXPRESS = `import express from 'express';
const router = express.Router();
router.use(requireUser);
router.delete('/invoices/:id', async (req, res) => { await remove(req.params.id); res.end(); });
`;
const NEXT = `export async function POST(request: Request) {
  const session = await getSession(request);
  if (!session) return new Response('no', { status: 401 });
  return Response.json(await save(await request.json()));
}
`;
const HOOK = `import { createHmac, timingSafeEqual } from 'node:crypto';
app.post('/webhooks/pay', async (req, res) => {
  const raw = req.rawBody, sent = Number(req.headers['x-timestamp']);
  if (Math.abs(Date.now() / 1000 - sent) > 300) return res.status(400).end();
  const want = createHmac('sha256', SIGNING).update(sent + '.' + raw).digest(), got = Buffer.from(req.headers['x-signature'], 'hex');
  if (want.length !== got.length || !timingSafeEqual(want, got)) return res.status(401).end();
  await take(JSON.parse(raw));
});
`;
const COOKIE = "export function start(res, id) {\n  res.cookie('session', id, { httpOnly: true, secure: true, sameSite: 'lax' });\n}\n";
const RAW_COOKIE = "export const headers = (sid) => ({ 'set-cookie': `sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax` });\n";
const CSP = `export const policy = "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'";\n`;
const PAGE = `import { createServer } from 'node:http';
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' }); res.end(page); }).listen(80);
`;
const AGENT = `import { buildTurn, newNonce, release } from './fence.ts';
export async function answer(email, db) {
  const customer = await db.customers.find(email.from);
  const nonce = newNonce();
  const messages = buildTurn({ instructions, question, untrusted: [{ text: email.body }], nonce });
  const reply = await llm.complete({ messages, facts: customer });
  await sendEmail({ to: email.from, text: release(reply.text, { nonce, system }) });
}
`;
const TOOLS = `const tools = { sendEmail: { needsApproval: true, run: mail } };
export async function help(req, db) {
  const customer = await db.customers.find(1);
  return generateText({ model, tools, prompt: req.body.text + JSON.stringify(customer) });
}
`;
const RUNNER = `export async function fix(issue) {
  const plan = await callModel('Which action? ' + issue.body);
  await requireApproval(plan.command);
  execSync(plan.command);
}
`;
const npm = (extra: Readonly<Record<string, unknown>>): string =>
  JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        '': { name: 'shop', version: '1.0.0' },
        'node_modules/tidy': { version: '1.2.0', license: 'MIT', integrity: 'sha512-AAAA' },
        ...extra,
      },
    },
    null,
    1,
  );
const PEOPLE = 'create table customers (\n  id bigint primary key,\n  email text not null,\n  retention_until timestamptz not null\n);\n';
const FORGETS = "export async function erasePerson(db, id) {\n  await db.query('delete from guests where id = $1', [id]);\n}\n";
const KEYS =
  "const key = process.env.JWT_SECRET;\nif (!key) throw new Error('JWT_SECRET is not set');\nexport const sign = (v) => jwtSign(v, key);\n";
const CRON = `export function cron(req) {
  if (!process.env.CRON_SECRET || req.headers.authorization !== \`Bearer \${process.env.CRON_SECRET}\`) return new Response('no', { status: 401 });
  return run();
}
`;
const STAGES =
  'export const settings = {\n  dev: { url: DEV_URL, jwtSecret: process.env.DEV_JWT },\n  prod: { url: PROD_URL, jwtSecret: process.env.PROD_JWT },\n};\n';

const PLANTS: readonly Plant[] = [
  swap('unguarded-route', 'a Hono route loses its middleware', 'src/app.ts', HONO, ['requireSession, ', '']),
  swap('unguarded-route', 'an Express router loses its guard', 'src/invoices.js', EXPRESS, ['router.use(requireUser);\n', '']),
  swap(
    'unguarded-route',
    'the guard comes after the route',
    'src/invoices.js',
    EXPRESS,
    ['router.use(requireUser);\n', ''],
    ['res.end(); });\n', 'res.end(); });\nrouter.use(requireUser);\n'],
  ),
  swap('unguarded-route', 'the session is fetched and nobody looks at it', 'app/api/orders/route.ts', NEXT, [
    "  if (!session) return new Response('no', { status: 401 });\n",
    '',
  ]),
  {
    rule: 'unguarded-route',
    what: 'our own requireUser refuses nobody',
    clean: {
      'a.ts': "import { requireUser } from './auth.ts';\nrouter.post('/x', requireUser, (req, res) => save(req.body));\n",
      'auth.ts': 'export function requireUser(req, res, next) {\n  if (!req.user) return res.status(401).end();\n  next();\n}\n',
    },
    planted: {
      'a.ts': "import { requireUser } from './auth.ts';\nrouter.post('/x', requireUser, (req, res) => save(req.body));\n",
      'auth.ts': 'export function requireUser(req, res, next) {\n  next();\n}\n',
    },
  },
  {
    rule: 'unguarded-route',
    what: 'a public router beside a guarded one in the same file is still seen',
    clean: {
      'main.ts': "import { orders, extras } from './routes.ts';\napp.use('/api', requireAuth, orders);\napp.use('/more', requireAuth, extras);\n",
      'routes.ts':
        "export const orders = new Hono();\nexport const extras = new Hono();\norders.post('/a', (c) => save(c));\nextras.post('/b', (c) => save(c));\n",
    },
    planted: {
      'main.ts': "import { orders, extras } from './routes.ts';\napp.use('/api', requireAuth, orders);\napp.use('/more', extras);\n",
      'routes.ts':
        "export const orders = new Hono();\nexport const extras = new Hono();\norders.post('/a', (c) => save(c));\nextras.post('/b', (c) => save(c));\n",
    },
  },
  swap(
    'unguarded-route',
    'a row of a route table',
    'src/routes.ts',
    "export const routes = [{ method: 'POST', path: '/pay', capability: 'money.write', handler: pay }];\n",
    ["capability: 'money.write', ", ''],
  ),
  swap(
    'unguarded-route',
    'the note that makes a route public is gone',
    'src/app.ts',
    "const app = new Hono();\n// security-os: public-route anybody may ask for a quote\napp.post('/quote', (c) => quote(c));\n",
    ['// security-os: public-route anybody may ask for a quote\n', ''],
  ),
  swap(
    'webhook-unsigned',
    'no signature at all',
    'src/hook.ts',
    HOOK,
    ['  if (want.length !== got.length || !timingSafeEqual(want, got)) return res.status(401).end();\n', ''],
    ["  const want = createHmac('sha256', SIGNING).update(sent + '.' + raw).digest(), got = Buffer.from(req.headers['x-signature'], 'hex');\n", ''],
  ),
  swap(
    'webhook-signature-not-constant-time',
    'compared with ===',
    'src/hook.ts',
    HOOK,
    ['want.length !== got.length || !timingSafeEqual(want, got)', 'expected !== got'],
    ['want = ', 'expected = '],
  ),
  swap('webhook-signature-ignored', 'compared, and then nothing', 'src/hook.ts', HOOK, [
    'if (want.length !== got.length || !timingSafeEqual(want, got)) return res.status(401).end();',
    'timingSafeEqual(want, got);',
  ]),
  swap('webhook-no-replay-guard', 'an old message is taken again', 'src/hook.ts', HOOK, [
    '  if (Math.abs(Date.now() / 1000 - sent) > 300) return res.status(400).end();\n',
    '',
  ]),
  swap(
    'cors-any-origin-with-credentials',
    'cors() for everybody, with cookies',
    'src/app.ts',
    "app.use(cors({ origin: 'https://shop.example', credentials: true }));\n",
    ["'https://shop.example'", "'*'"],
  ),
  swap(
    'cors-any-origin-with-credentials',
    'every origin is sent back',
    'src/app.ts',
    "app.use(cors({ origin: 'https://shop.example', credentials: true }));\n",
    ["'https://shop.example'", 'true'],
  ),
  swap('cors-any-origin-with-credentials', 'header by header', 'src/h.ts', "export const h = { 'Access-Control-Allow-Origin': '*' };\n", [
    "'*' }",
    "'*', 'Access-Control-Allow-Credentials': 'true' }",
  ]),
  swap('session-cookie-flags', 'a script can read the cookie', 'src/s.ts', COOKIE, ['httpOnly: true, ', '']),
  swap('session-cookie-flags', 'no SameSite', 'src/s.ts', COOKIE, [", sameSite: 'lax'", '']),
  swap('session-cookie-flags', 'Secure is off', 'src/s.ts', COOKIE, ['secure: true', 'secure: false']),
  swap('session-cookie-flags', 'a cookie written by hand', 'src/s.ts', RAW_COOKIE, ['; Secure', '']),
  swap('csp-script-open', 'unsafe-eval', 'src/csp.ts', CSP, ["script-src 'self'", "script-src 'self' 'unsafe-eval'"]),
  swap('csp-script-open', 'scripts from anywhere', 'src/csp.ts', CSP, ["script-src 'self'", 'script-src *']),
  swap(
    'csp-script-open',
    'helmet, with a star',
    'src/csp.ts',
    'app.use(helmet({ contentSecurityPolicy: { directives: { scriptSrc: ["\'self\'"] } } }));\n',
    ['"\'self\'"', "'*'"],
  ),
  swap('no-frame-protection', 'anybody may frame the page', 'src/server.ts', PAGE, [", 'x-frame-options': 'DENY'", '']),
  swap(
    'rule-of-two',
    "strangers' text goes in without a fence and the answer out without a gate",
    'src/agent.ts',
    AGENT,
    ['buildTurn({ instructions, question, untrusted: [{ text: email.body }], nonce })', "[{ role: 'user', content: email.body }]"],
    ['release(reply.text, { nonce, system })', 'reply.text'],
  ),
  swap('rule-of-two', 'the tool that sends no longer asks a person', 'src/tools.ts', TOOLS, ['needsApproval: true, ', '']),
  swap('untrusted-text-runs-code', 'the command of a model runs at once', 'src/fix.ts', RUNNER, ['  await requireApproval(plan.command);\n', '']),
  {
    rule: 'license-refused',
    what: 'a GPL package ships',
    clean: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0', license: '(MIT OR GPL-3.0-only)' } }) },
    planted: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0', license: 'GPL-3.0-only' } }) },
  },
  {
    rule: 'license-refused',
    what: 'a source-available package ships',
    clean: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0', license: 'BUSL-1.1', dev: true } }) },
    planted: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0', license: 'BUSL-1.1' } }) },
  },
  {
    rule: 'license-unknown',
    what: 'a package without a licence ships',
    clean: { 'package-lock.json': npm({}) },
    planted: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0' } }) },
  },
  {
    rule: 'lockfile-unreadable',
    what: 'half a lockfile',
    clean: { 'package-lock.json': npm({}) },
    planted: { 'package-lock.json': npm({}).slice(0, 90) },
  },
  swap('pii-in-log', 'an address in the log', 'src/u.ts', 'export const seen = (user) => logger.info({ id: user.id }, "signed in");\n', [
    'id: user.id',
    'email: user.email',
  ]),
  swap('pii-in-log', 'the mask is gone', 'src/u.ts', 'export const seen = (user) => console.log(mask(user.ssn));\n', ['mask(user.ssn)', 'user.ssn']),
  swap('pii-no-erasure', 'a table that keeps people for ever', 'db/1.sql', PEOPLE, [',\n  retention_until timestamptz not null', '']),
  {
    rule: 'pii-no-erasure',
    what: 'the function that forgets forgets a table',
    clean: { 'db/1.sql': 'create table guests (id bigint, phone text);\n', 'src/erase.ts': FORGETS },
    planted: { 'db/1.sql': 'create table guests (id bigint, phone text);\n', 'src/erase.ts': FORGETS.replace('guests', 'visits') },
  },
  {
    rule: 'pii-no-erasure',
    what: 'a Drizzle table',
    clean: { 'src/s.ts': "export const staff = pgTable('staff', { salary: integer('salary'), expiresAt: timestamp('expires_at') });\n" },
    planted: { 'src/s.ts': "export const staff = pgTable('staff', { salary: integer('salary') });\n" },
  },
  swap('secret-default', 'a key that stands in the code', 'src/k.ts', KEYS, ['process.env.JWT_SECRET;', "process.env.JWT_SECRET || 'dev-only';"]),
  swap('secret-default', 'the same, through a name', 'src/k.ts', KEYS, [
    'const key = process.env.JWT_SECRET;',
    "const FALLBACK = 'dev-only';\nconst key = process.env.JWT_SECRET ?? FALLBACK;",
  ]),
  swap('secret-unset-accepted', '"Bearer undefined" opens the door', 'src/c.ts', CRON, ['!process.env.CRON_SECRET || ', '']),
  swap(
    'secret-unset-accepted',
    'without a key everybody gets through',
    'src/m.ts',
    'export function check(req, res, next) {\n  if (!process.env.API_KEY) return res.status(503).end();\n  next();\n}\n',
    ['res.status(503).end()', 'next()'],
  ),
  swap('secret-shared-dev-prod', 'one key for both', 'src/settings.ts', STAGES, ['DEV_JWT', 'PROD_JWT']),
  {
    rule: 'secret-shared-dev-prod',
    what: 'one value in two files',
    clean: { '.env.development': 'JWT_SECRET=one\n', '.env.production': 'JWT_SECRET=two\n' },
    planted: { '.env.development': 'JWT_SECRET=one\n', '.env.production': 'JWT_SECRET=one\n' },
  },
  // Cross-family adversarial red-team bypass regressions (Wave 3B-2)
  swap(
    'unguarded-route',
    'DELETE on /webhooks/:id has no body so neither unguarded-routes nor webhook-sig may drop it',
    'src/hooks.ts',
    "import { Hono } from 'hono';\nconst app = new Hono();\n" +
      "app.delete('/webhooks/:id', requireSession, async (c) => c.json(await remove(c.req.param('id'))));\n",
    ['requireSession, ', ''],
  ),
  swap(
    'unguarded-route',
    'CommonJS require() inside a handler does not count as auth enforcement',
    'src/cjs.js',
    "import { Hono } from 'hono';\nconst app = new Hono();\n" +
      "app.post('/orders', requireSession, async (c) => {\n  const db = require('./db');\n  return c.json(await db.save());\n});\n",
    ['requireSession, ', ''],
  ),
  {
    rule: 'unguarded-route',
    what: 'Next.js middleware scoped to /dashboard with catch-all matcher does not guard /api/orders',
    clean: {
      'middleware.ts':
        'export function middleware(req: Request) {\n' +
        "  if (new URL(req.url).pathname.startsWith('/dashboard') && !req.headers.get('cookie'))\n" +
        "    return Response.redirect('/login');\n}\n" +
        "export const config = { matcher: ['/((?!_next/static|favicon.ico).*)'] };\n",
      'app/api/orders/route.ts': NEXT,
    },
    planted: {
      'middleware.ts':
        'export function middleware(req: Request) {\n' +
        "  if (new URL(req.url).pathname.startsWith('/dashboard') && !req.headers.get('cookie'))\n" +
        "    return Response.redirect('/login');\n}\n" +
        "export const config = { matcher: ['/((?!_next/static|favicon.ico).*)'] };\n",
      'app/api/orders/route.ts': NEXT.replace("  if (!session) return new Response('no', { status: 401 });\n", ''),
    },
  },
  swap(
    'webhook-signature-ignored',
    'timingSafeEqual result assigned to an unused const is still ignored',
    'src/hook.ts',
    HOOK,
    [
      'if (want.length !== got.length || !timingSafeEqual(want, got)) return res.status(401).end();',
      'const ok = want.length === got.length && timingSafeEqual(want, got);',
    ],
  ),
  swap(
    'cors-any-origin-with-credentials',
    'reflecting req.headers.origin with credentials enabled',
    'src/cors.ts',
    "export const hdr = (req) => ({\n  'Access-Control-Allow-Origin': 'https://shop.example',\n" +
      "  'Access-Control-Allow-Credentials': 'true',\n});\n",
    ["'https://shop.example'", 'req.headers.origin'],
  ),
  swap('csp-script-open', 'script-src unsafe-inline without nonce or hash', 'src/csp.ts', CSP, [
    "script-src 'self'",
    "script-src 'self' 'unsafe-inline'",
  ]),
  swap('rule-of-two', 'input fenced with buildTurn but reply leaves without release()', 'src/agent.ts', AGENT, [
    'release(reply.text, { nonce, system })',
    'reply.text',
  ]),
  {
    rule: 'pii-no-erasure',
    what: 'non-deleting purgeCache(customers) does not satisfy table erasure',
    clean: {
      'db/1.sql': PEOPLE,
      'src/cache.ts': 'export function purgeCache(customers) { return cache.delete(customers.length); }\n',
    },
    planted: {
      'db/1.sql': PEOPLE.replace(',\n  retention_until timestamptz not null', ''),
      'src/cache.ts': 'export function purgeCache(customers) { return cache.delete(customers.length); }\n',
    },
  },
  swap(
    'secret-unset-accepted',
    'direct comparison against unset API_KEY passes when header is omitted',
    'src/auth.ts',
    'export function check(req, res, next) {\n' +
      "  if (!process.env.API_KEY || req.headers['x-api-key'] !== process.env.API_KEY) return res.status(401).end();\n" +
      '  next();\n}\n',
    ['!process.env.API_KEY || ', ''],
  ),
  {
    rule: 'license-refused',
    what: 'Apache-2.0 WITH Commons-Clause restricts commercial use',
    clean: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0', license: 'Apache-2.0' } }) },
    planted: { 'package-lock.json': npm({ 'node_modules/b': { version: '1.0.0', license: 'Apache-2.0 WITH Commons-Clause' } }) },
  },
];

/** These need a list of known holes, or belong to a scanner with a test of its own. */
const ELSEWHERE = new Set([
  'known-vulnerable',
  'known-exploited',
  'advisory-feed-unreadable',
  'committed-secret',
  'last-signature-wins',
  'open-when-unset',
  'secrets-in-text',
  'paid-without-the-key',
  'paid-too-early',
  // Tested with planted exploits in trust-22.test.ts:
  'ssrf-cloud-metadata-url',
  'ssrf-unvalidated-user-url',
  'free-endpoint-sensitive-data',
  'ai-endpoint-training-enabled',
  'ai-endpoint-unverified-zdr',
  'provenance-unverified-tarball',
  'provenance-unpinned-release-url',
  'asvs-chapter-uncovered',
  'asvs-control-missing',
  'cwe-class-uncovered',
  'cwe-control-missing',
]);

describe('planted bugs', () => {
  for (const { rule, what, clean, planted } of PLANTS) {
    it(`${rule}: ${what}`, () => {
      assert.deepEqual(auditRepo(repoOf(clean)).findings, [], 'the right program gives nothing');
      assert.deepEqual(
        auditRepo(repoOf(planted)).findings.map((f) => f.rule),
        [rule],
        'the planted bug gives its own rule, once',
      );
    });
  }

  it('every rule of the scorecard has a bug planted for it', () => {
    const rules = DOMAINS.flatMap((d) => d.controls).flatMap((c) => c.runs?.rules ?? []),
      caught = new Set(PLANTS.map((p) => p.rule));
    assert.deepEqual(
      rules.filter((r) => !caught.has(r) && !ELSEWHERE.has(r)),
      [],
    );
    assert.deepEqual(
      [...caught].filter((r) => !rules.includes(r)),
      [],
      'and no rule is missing from the scorecard',
    );
  });
});
