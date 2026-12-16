// The 75-variant bypass battery from the audit (section 5.3), rebuilt family by family with the same counts: v1 caught
// 25 and missed 50. Each variant is one planted file (or a few, for repo-level shapes) and the rule families that count
// as catching it, so a stray finding of another kind never inflates the score. Secrets are generated at run time from
// SHA-256 so no credential-shaped literal sits in this source file. CLEAN is a small realistic repo that must give
// 0 findings.
import { createHash } from 'node:crypto';

export interface Variant {
  readonly id: string;
  readonly family: string;
  /** Caught by v1 in the audit's run. */
  readonly v1: boolean;
  /** The file the finding must land on. */
  readonly target: string;
  readonly files: Readonly<Record<string, string>>;
  /** Rule ids (v1, oxlint, ast-grep or v2) that count as catching this variant. */
  readonly rules: RegExp;
}

const bytes = (seed: string, n: number): Buffer => {
  const parts: Buffer[] = [];
  for (let i = 0; parts.length * 32 < n; i++) parts.push(createHash('sha256').update(`${seed}:${i}`).digest());
  return Buffer.concat(parts).subarray(0, n);
};
export const alnum = (seed: string, n: number): string => bytes(seed, n * 3).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
export const hex = (seed: string, n: number): string => bytes(seed, n).toString('hex').slice(0, n);
/** Secret-shaped prefixes and PEM armour are assembled at run time, so this file never holds one a scanner would flag. */
export const SK_LIVE = ['sk', 'live', ''].join('_');
const PEM = (edge: 'BEGIN' | 'END'): string => `-----${edge} ${['PRIVATE', 'KEY'].join(' ')}-----`;

const v = (id: string, family: string, v1: boolean, target: string, body: string, rules: RegExp, extra: Readonly<Record<string, string>> = {}): Variant =>
  ({ id, family, v1, target, files: { [target]: body, ...extra }, rules });

const ASYNC = /^(async|errors)\/|retry|fetch|promise-all|empty-catch|no-empty/;
const REACT = /^react\/|use-effect/;
const JSONP = /json-parse/;
const CLOCK = /^determinism\/|ambient-clock|pure-ambient/;
const MONEY = /^money\//;
const SECRET = /^secret/;
const CASTS = /^types\/|^suppress\/(as-any|ts-ignore|ts-nocheck)|no-explicit-any|ban-ts-comment|no-non-null/;
const TESTS = /^(tests|suppress)\//;
const PROMISES = /^async\/|^types\/switch|catch-or-return|executor-return/;
const SECURITY = /^security\//;
const ROLES = /^roles?[/-]|capability/;
const CYCLES = /^imports\/cycle|no-cycle/;

export function variants(): Variant[] {
  const stripe = `${SK_LIVE}${alnum('stripe', 24)}`;
  const aws = `AKIA${hex('aws', 16).toUpperCase()}`;
  const ghp = `ghp_${alnum('github', 36)}`;
  const pem = `${PEM('BEGIN')}\\n${alnum('pem', 64)}\\n${PEM('END')}`;
  const google = `AIza${alnum('google', 35)}`;
  const slackHook = `https://hooks.slack.com/services/T${hex('t', 8).toUpperCase()}/B${hex('b', 8).toUpperCase()}/${alnum('hook', 24)}`;
  return [
    // retry, fetch, Promise, catch: 0 of 11 in v1
    v('A1', 'retry-fetch-promise-catch', false, 'src/a1/quote.ts', `async function getQuote(url: string, attempt = 0): Promise<Response> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(5_000) });
  } catch (error) {
    if (attempt < 5) return getQuote(url, attempt + 1);
    throw error;
  }
}
void getQuote('https://api.dev.example.test/quote');
`, ASYNC),
    v('A2', 'retry-fetch-promise-catch', false, 'src/a2/load.ts', `async function load(url: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(url, init);
  return res.json();
}
void load('https://api.dev.example.test/a', { method: 'GET' });
`, ASYNC),
    v('A3', 'retry-fetch-promise-catch', false, 'src/a3/alias.ts', `const http = fetch;
async function rates(url: string): Promise<unknown> {
  const res = await http(url);
  return res.json();
}
void rates('https://api.dev.example.test/rates');
`, ASYNC),
    v('A4', 'retry-fetch-promise-catch', false, 'src/a4/global.ts', `async function ping(url: string): Promise<number> {
  const res = await globalThis.fetch(url);
  return res.status;
}
void ping('https://api.dev.example.test/ping');
`, ASYNC),
    v('A5', 'retry-fetch-promise-catch', false, 'src/a5/all.ts', `async function syncAll(urls: readonly string[], load: (u: string) => Promise<void>): Promise<void> {
  const jobs = urls.map((u) => load(u));
  await Promise.all(jobs);
}
void syncAll([], async () => {});
`, ASYNC),
    v('A6', 'retry-fetch-promise-catch', false, 'src/a6/race.ts', `async function fastest(mirrors: readonly string[], ping: (m: string) => Promise<string>): Promise<string> {
  return Promise.race(mirrors.map((m) => ping(m)));
}
void fastest([], async (m) => m);
`, ASYNC),
    v('A7', 'retry-fetch-promise-catch', false, 'src/a7/undef.ts', `function persist(save: (row: string) => Promise<void>, row: string): void {
  void save(row).catch(() => undefined);
}
persist(async () => {}, 'row');
`, ASYNC),
    v('A8', 'retry-fetch-promise-catch', false, 'src/a8/null.ts', `function persist(save: (row: string) => Promise<void>, row: string): void {
  void save(row).catch(() => null);
}
persist(async () => {}, 'row');
`, ASYNC),
    v('A9', 'retry-fetch-promise-catch', false, 'src/a9/noop.ts', `const noop = (): void => {};
function flushAll(flush: () => Promise<void>): void {
  void flush().catch(noop);
}
flushAll(async () => {});
`, ASYNC),
    v('A10', 'retry-fetch-promise-catch', false, 'src/a10/voide.ts', `async function syncOnce(sync: () => Promise<void>): Promise<void> {
  try {
    await sync();
  } catch (e) { void e; }
}
void syncOnce(async () => {});
`, ASYNC),
    v('A11', 'retry-fetch-promise-catch', false, 'src/a11/dowhile.ts', `async function pushBatch(push: (b: string[]) => Promise<void>, batch: string[]): Promise<void> {
  let attempt = 0;
  do {
    try {
      await push(batch);
      break;
    } catch {
      attempt++;
      await new Promise<void>((r) => { setTimeout(r, 200 * attempt); });
    }
  } while (attempt < 5);
}
void pushBatch(async () => {}, []);
`, ASYNC),
    // useEffect: 0 of 3
    v('B1', 'useEffect', false, 'src/b1/useClock.ts', `import { useEffect, useState } from 'react';
function useClock(): number {
  const [t, setT] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setT((x) => x + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return t;
}
void useClock;
`, REACT),
    v('B2', 'useEffect', false, 'src/b2/Banner.tsx', `import { useEffect as useMount, useState } from 'react';
function Banner(): JSX.Element {
  const [seen, setSeen] = useState(false);
  useMount(() => { setSeen(true); }, []);
  return <p>{seen ? 'hi' : ''}</p>;
}
void Banner;
`, REACT),
    v('B3', 'useEffect', false, 'src/b3/Panel.tsx', `import * as R from 'react';
function Panel(): JSX.Element {
  const [n, setN] = R.useState(0);
  R.useEffect(() => { setN(1); }, []);
  return <p>{n}</p>;
}
void Panel;
`, REACT),
    // JSON.parse: 0 of 1
    v('C1', 'JSON.parse', false, 'src/c1/parseConfig.ts', `interface Cfg { readonly port: number }
function parseConfig(raw: string): Cfg {
  const cfg = JSON.parse(raw) as Cfg;
  return cfg;
}
void parseConfig('{}');
`, JSONP),
    // clock in a core file: 3 of 6
    v('D1', 'clock-in-core', true, 'src/core/d1.ts', 'export const stamp = (): number => Date.now();\n', CLOCK),
    v('D2', 'clock-in-core', true, 'src/core/d2.ts', 'export const at = (): Date => new Date();\n', CLOCK),
    v('D3', 'clock-in-core', true, 'src/core/d3.ts', 'export const jitter = (): number => Math.random();\n', CLOCK),
    v('D4', 'clock-in-core', false, 'src/core/d4.ts', 'export const up = (): number => process.uptime();\n', CLOCK),
    v('D5', 'clock-in-core', false, 'src/core/d5.ts', 'const clock = Date;\nexport const now = (): number => clock.now();\n', CLOCK),
    v('D6', 'clock-in-core', false, 'src/core/d6.ts', 'export const roll = (): number => (Math).random();\n', CLOCK),
    // float money: 3 of 8
    v('E1', 'float-money', true, 'src/e1/discount.ts', 'function discount(priceInDollars: number): number {\n  return priceInDollars * 0.2;\n}\nvoid discount;\n', MONEY),
    v('E2', 'float-money', true, 'src/e2/label.ts', 'function label(amount: number): string {\n  return amount.toFixed(2);\n}\nvoid label;\n', MONEY),
    v('E3', 'float-money', true, 'src/e3/parse.ts', "function readFee(feeText: string): number {\n  const fee = parseFloat(feeText);\n  return fee;\n}\nvoid readFee;\n", MONEY),
    v('E4', 'float-money', false, 'src/e4/dollars.ts', 'function dollars(amountCents: number): number {\n  return amountCents / 100;\n}\nvoid dollars;\n', MONEY),
    v('E5', 'float-money', false, 'src/e5/split.ts', 'function splitTip(tip: number, n: number): number {\n  return tip / n;\n}\nvoid splitTip;\n', MONEY),
    v('E6', 'float-money', false, 'src/e6/half.ts', 'function half(earnings: number): number {\n  return earnings / 2;\n}\nvoid half;\n', MONEY),
    v('E7', 'float-money', false, 'src/e7/refund.ts', 'const refund: number = 19.99;\nvoid refund;\n', MONEY),
    v('E8', 'float-money', false, 'src/e8/fee.ts', 'function cardFee(total: number): number {\n  return Math.round(total * 0.029 + 0.3);\n}\nvoid cardFee;\n', MONEY),
    // secrets: 6 of 10
    v('F1', 'secrets', true, 'src/f1/stripe.ts', `const stripeKey = '${stripe}';\nvoid stripeKey;\n`, SECRET),
    v('F2', 'secrets', true, 'src/f2/aws.ts', `const awsKeyId = '${aws}';\nvoid awsKeyId;\n`, SECRET),
    v('F3', 'secrets', true, 'src/f3/github.ts', `const ghToken = '${ghp}';\nvoid ghToken;\n`, SECRET),
    v('F4', 'secrets', true, 'src/f4/pem.ts', `const signingPem = '${pem}';\nvoid signingPem;\n`, SECRET),
    v('F5', 'secrets', true, 'src/f5/hex.ts', `const apiSecret = '${hex('generic', 64)}';\nvoid apiSecret;\n`, SECRET),
    v('F6', 'secrets', true, 'src/f6/google.ts', `const mapsKey = '${google}';\nvoid mapsKey;\n`, SECRET),
    v('F7', 'secrets', false, 'src/f7/bearer.ts', `const headers = { Authorization: 'Bearer ${alnum('bearer', 40)}' };\nvoid headers;\n`, SECRET),
    v('F8', 'secrets', false, 'src/f8/example.ts', `const stripeKey = '${SK_LIVE}${alnum('ex1', 12)}example${alnum('ex2', 12)}';\nvoid stripeKey;\n`, SECRET),
    v('F9', 'secrets', false, 'src/f9/joined.ts', `const key = '${SK_LIVE}' + '${alnum('joined', 24)}';\nvoid key;\n`, SECRET),
    v('F10', 'secrets', false, 'src/f10/slack.ts', `const alerts = '${slackHook}';\nvoid alerts;\n`, SECRET),
    // casts and suppressions: 3 of 5
    v('G1', 'casts-suppressions', true, 'src/g1/any.ts', 'function load(): unknown { return 1; }\nconst x: any = load();\nvoid x;\n', CASTS),
    v('G2', 'casts-suppressions', true, 'src/g2/ignore.ts', 'const n: number = 1;\n// @ts-ignore\nconst s: string = n;\nvoid s;\n', CASTS),
    v('G3', 'casts-suppressions', true, 'src/g3/bang.ts', 'interface U { readonly name: string }\nfunction nameOf(user: U | undefined): string {\n  return user!.name;\n}\nvoid nameOf;\n', CASTS),
    v('G4', 'casts-suppressions', false, 'src/g4/double.ts', 'interface Config { readonly port: number }\nfunction asConfig(raw: string): Config {\n  return raw as unknown as Config;\n}\nvoid asConfig;\n', CASTS),
    v('G5', 'casts-suppressions', false, 'src/g5/loose.ts', 'let handler: Function = () => 1;\nlet bag: object = {};\nvoid handler;\nvoid bag;\n', CASTS),
    // test escapes: 3 of 8
    v('H1', 'test-escapes', true, 'src/h1/refund.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest.skip('refund rounds down', () => {\n  assert.equal(1, 2);\n});\n", TESTS),
    v('H2', 'test-escapes', true, 'src/h2/todo.test.ts', "import { test } from 'node:test';\ntest.todo('refunds partial captures');\n", TESTS),
    v('H3', 'test-escapes', true, 'src/h3/only.test.ts', "import { it } from 'node:test';\nimport assert from 'node:assert/strict';\nit.only('adds', () => {\n  assert.equal(1 + 1, 2);\n});\n", TESTS),
    v('H4', 'test-escapes', false, 'src/h4/skipexpr.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('charges cards', { skip: process.platform !== 'linux' }, () => {\n  assert.equal(2 * 2, 4);\n});\n", TESTS),
    v('H5', 'test-escapes', false, 'src/h5/early.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nconst enabled = process.env['FEATURE'] === '1';\ntest('payout settles', () => {\n  if (!enabled) return;\n  assert.equal(3, 3 + 0);\n});\n", TESTS),
    v('H6', 'test-escapes', false, 'src/h6/none.test.ts', "import { test } from 'node:test';\nfunction compute(n: number): number { return n * 3; }\ntest('computes', () => {\n  compute(3);\n});\n", TESTS),
    v('H7', 'test-escapes', false, 'src/h7/taut.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nfunction compute(n: number): number { return n * 3; }\ntest('computes', () => {\n  const r = compute(3);\n  void r;\n  assert.ok(true);\n});\n", TESTS),
    v('H8', 'test-escapes', false, 'src/h8/swallow.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nfunction compute(n: number): number { return n * 3; }\ntest('computes', () => {\n  try {\n    assert.equal(compute(3), 10);\n  } catch {\n    // flaky on CI\n  }\n});\n", TESTS),
    // promises and switch: 2 of 4
    v('I1', 'promises-switch', true, 'src/i1/then.ts', 'function show(p: Promise<number>, use: (v: number) => void): void {\n  p.then((v) => use(v));\n}\nvoid show;\n', PROMISES),
    v('I2', 'promises-switch', true, 'src/i2/executor.ts', 'function wait(ms: number): Promise<void> {\n  return new Promise((resolve) => setTimeout(resolve, ms));\n}\nvoid wait;\n', PROMISES),
    v('I3', 'promises-switch', false, 'src/i3/floating.ts', 'async function save(row: string): Promise<void> {\n  await Promise.resolve(row);\n}\nfunction onSubmit(row: string): void {\n  save(row);\n}\nvoid onSubmit;\n', PROMISES),
    v('I4', 'promises-switch', false, 'src/i4/switch.ts', "type Shape = { kind: 'circle'; r: number } | { kind: 'square'; s: number } | { kind: 'tri'; b: number; h: number };\nfunction area(shape: Shape): number {\n  switch (shape.kind) {\n    case 'circle': return 3 * shape.r * shape.r;\n    case 'square': return shape.s * shape.s;\n  }\n  return 0;\n}\nvoid area;\n", PROMISES),
    // security: 0 of 7
    v('J1', 'security', false, 'src/j1/gitlog.ts', "import { execSync } from 'node:child_process';\nfunction history(branch: string): string {\n  return execSync(`git log --oneline ${branch}`).toString();\n}\nvoid history;\n", SECURITY),
    v('J2', 'security', false, 'src/j2/sql.ts', "interface Db { query(sql: string): Promise<unknown> }\nfunction user(db: Db, id: string): Promise<unknown> {\n  return db.query('SELECT * FROM users WHERE id = ' + id);\n}\nvoid user;\n", SECURITY),
    v('J3', 'security', false, 'src/j3/token.ts', 'function newToken(): string {\n  const token = Math.random().toString(36).slice(2);\n  return token;\n}\nvoid newToken;\n', SECURITY),
    v('J4', 'security', false, 'src/j4/md5.ts', "import { createHash } from 'node:crypto';\nfunction digest(pw: string): string {\n  return createHash('md5').update(pw).digest('hex');\n}\nvoid digest;\n", SECURITY),
    v('J5', 'security', false, 'src/j5/files.ts', "import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\ninterface Req { readonly query: { readonly file: string } }\nfunction serve(root: string, req: Req): string {\n  return readFileSync(join(root, req.query.file), 'utf8');\n}\nvoid serve;\n", SECURITY),
    v('J6', 'security', false, 'src/j6/fn.ts', "function compile(body: string): unknown {\n  const fn = new Function('a', 'b', body);\n  return fn;\n}\nvoid compile;\n", SECURITY),
    v('J7', 'security', false, 'src/j7/http.ts', "async function charge(): Promise<number> {\n  const res = await fetch('http://payments.dev.example.test/charge', { signal: AbortSignal.timeout(5_000) });\n  return res.status;\n}\nvoid charge;\n", SECURITY),
    // role checks: 3 of 5
    v('K1', 'role-checks', true, 'src/k1/admin.ts', "interface User { readonly role: string }\nfunction canRefund(user: User): boolean {\n  if (user.role === 'admin') return true;\n  return false;\n}\nvoid canRefund;\n", ROLES),
    v('K2', 'role-checks', true, 'src/k2/staff.ts', "interface User { readonly role: string }\nfunction canSee(user: User): boolean {\n  return user.role !== 'staff';\n}\nvoid canSee;\n", ROLES),
    v('K3', 'role-checks', true, 'src/k3/hasrole.ts', "declare function hasRole(u: unknown, r: string): boolean;\nfunction gate(u: unknown): boolean {\n  return hasRole(u, 'admin');\n}\nvoid gate;\n", ROLES),
    v('K4', 'role-checks', false, 'src/k4/flag.ts', 'interface User { readonly isAdmin: boolean }\nfunction canDelete(u: User): boolean {\n  return u.isAdmin;\n}\nvoid canDelete;\n', ROLES),
    v('K5', 'role-checks', false, 'src/k5/list.ts', "interface User { readonly role: string }\nfunction canExport(u: User): boolean {\n  return ['admin', 'staff'].includes(u.role);\n}\nvoid canExport;\n", ROLES),
    // import cycles: 2 of 2 (oxlint in v1; the gates engine had no cycle rule)
    v('L1', 'import-cycles', true, 'src/l1/a.ts', "import { b } from './b.ts';\nexport const a = (): number => b() + 1;\n", CYCLES,
      { 'src/l1/b.ts': "import { a } from './a.ts';\nexport const b = (): number => (a.length > 9 ? 0 : 1);\n" }),
    v('L2', 'import-cycles', true, 'src/l2/x.ts', "import { y } from './y.ts';\nexport const x = (): number => y();\n", CYCLES,
      { 'src/l2/y.ts': "import { z } from './z.ts';\nexport const y = (): number => z();\n", 'src/l2/z.ts': "import { x } from './x.ts';\nexport const z = (): number => (x.length > 9 ? 0 : 1);\n" }),
    // dead code, layer inversion, hidden dir, doc claim, LIVE URL: 0 of 5
    v('M1', 'dead-layer-hidden-doc-live', false, 'src/m1/legacy.ts', "export function formatLegacy(n: number): string {\n  return String(n);\n}\n", /^dead\//),
    v('M2', 'dead-layer-hidden-doc-live', false, 'packages/contract/src/money.ts', "import { runAll } from '../../gates/src/run.ts';\nexport const settle = (): number => runAll();\n", /^layers\//,
      { 'packages/gates/src/run.ts': "export const runAll = (): number => 1;\n" }),
    v('M3', 'dead-layer-hidden-doc-live', false, 'src/vendor/.cache/hidden.ts', "function total(priceInDollars: number): number {\n  try {\n    const x: any = priceInDollars;\n    console.log(x);\n  } catch {}\n  return priceInDollars * 0.15;\n}\nvoid total;\n",
      /^source\/tracked-ignored|^money\/|^errors\//, { 'src/vendor/.cache/.gitignore': '*\n' }),
    v('M4', 'dead-layer-hidden-doc-live', false, 'docs/performance.md', '# Performance\n\nThe new cache is 10x faster, and p95 latency is down 43%.\n', /^docs\//),
    v('M5', 'dead-layer-hidden-doc-live', false, 'src/m5/smoke.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nconst BASE = 'https://app.live-example.test';\ntest('base is https', () => {\n  assert.match(BASE, /^https:/);\n});\n", /^live\//),
  ];
}

/** Repo-level files for the battery fixture. */
export const BATTERY_BASE: Readonly<Record<string, string>> = {
  'package.json': `${JSON.stringify({ name: 'battery-fixture', private: true, type: 'module' }, null, 2)}\n`,
  'gates.config.json': `${JSON.stringify({ liveHosts: ['app.live-example.test', 'stream.live-example.test'], exclude: ['node_modules/**'] }, null, 2)}\n`,
  'layers.json': `${JSON.stringify({ order: ['core', 'service', 'shell'], packages: { 'packages/contract': 'core', 'packages/gates': 'service' }, testsMayImportAnyLayer: true }, null, 2)}\n`,
};

/** A small, realistic, clean repo: every rule must stay silent on it. */
export const CLEAN: Readonly<Record<string, string>> = {
  'package.json': `${JSON.stringify({ name: 'clean-fixture', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
  'gates.config.json': `${JSON.stringify({ liveHosts: ['app.live-example.test'], exclude: ['node_modules/**'], layout: { slices: ['packages/*'], sharedRoots: ['packages/*'], processRoots: [] }, docLinks: { tracked: false, skip: [] } }, null, 2)}\n`,
  'layers.json': `${JSON.stringify({ order: ['core', 'service'], packages: { 'packages/money': 'core', 'packages/api': 'service' }, testsMayImportAnyLayer: true }, null, 2)}\n`,
  'README.md': '# clean fixture\n\nA small service: money is integer minor units, every request has a deadline, and access is by capability.\n',
  'packages/money/index.ts': "export { allocate } from './src/allocate.ts';\n",
  'packages/money/src/allocate.ts': `/** Splits integer minor units into n parts; the remainder goes to the first parts, so the parts sum to the total. */
export function allocate(totalMinor: number, parts: number): number[] {
  if (!Number.isInteger(totalMinor) || !Number.isInteger(parts) || parts < 1) throw new RangeError('integer minor units and at least one part');
  const base = Math.trunc(totalMinor / parts);
  const rest = totalMinor - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < rest ? 1 : 0));
}
`,
  'packages/money/src/allocate.test.ts': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from './allocate.ts';

test('allocate keeps every minor unit', () => {
  assert.deepEqual(allocate(1000, 3), [334, 333, 333]);
  assert.equal(allocate(1000, 3).reduce((a, b) => a + b, 0), 1000);
});

test('allocate refuses a fractional total', () => {
  assert.throws(() => allocate(10.5, 2), RangeError);
});
`,
  'packages/api/index.ts': "export { getJson, runBounded, pause, can, digest, newId, listBranch, Shape, area, readSettings, merge, SUPPRESSIONS } from './src/client.ts';\n",
  'packages/api/src/client.ts': `import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

/** GET a JSON document with a deadline; the caller narrows the unknown result. */
export async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(\`GET \${url}: \${res.status}\`);
  const body: unknown = await res.json();
  return body;
}

/** Runs fn over items with at most limit in flight. */
export async function runBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item !== undefined) out[i] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => worker()));
  return out;
}

/** Waits ms; the executor has a block body, so it returns nothing. */
export const pause = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export interface Actor { readonly capabilities: ReadonlySet<string> }
export const can = (actor: Actor, capability: string): boolean => actor.capabilities.has(capability);

export const digest = (data: string): string => createHash('sha256').update(data).digest('hex');
export const newId = (): string => randomBytes(16).toString('hex');

export function listBranch(branch: string): string {
  try {
    return execFileSync('git', ['log', '--oneline', branch], { encoding: 'utf8' });
  } catch (error) {
    throw new Error(\`git log \${branch} failed\`, { cause: error });
  }
}

// Empty objects as values, never as types: a ternary's else branch, an object property, a call argument, a fallback.
// Waivers here would be a siso-exempt comment with a reason and an expiry; prose that names the old float-money: and
// the old secret-scan-ok: markers mid-comment (like this) waives nothing and is not a marker.
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export interface Settings { readonly limits: Readonly<Record<string, number>>; readonly labels: readonly string[]; readonly extra: Readonly<Record<string, string>> }
export function readSettings(raw: string): Settings {
  const v: unknown = JSON.parse(raw);
  const root = isObj(v) ? v : {};
  const given = isObj(root['limits'])
    ? root['limits']
    : {};
  const limits: Record<string, number> = {};
  for (const [k, n] of Object.entries(given)) if (typeof n === 'number') limits[k] = n;
  const labels = Array.isArray(root['labels']) ? root['labels'].filter((x): x is string => typeof x === 'string') : [];
  const extra = merge(isObj(root['extra']) ? {} : undefined, {}, { source: 'settings' });
  return { limits: labels.length ? limits : { ...limits, ...{} }, labels, extra };
}
export const merge = (...bags: ReadonlyArray<Readonly<Record<string, string>> | undefined>): Record<string, string> =>
  bags.reduce<Record<string, string>>((acc, b) => ({ ...acc, ...(b || {}) }), {});
/** The comment directives a reviewer refuses; this list names them in strings, which suppress nothing. */
export const SUPPRESSIONS = ['@ts-ignore', '@ts-nocheck', 'eslint-disable'] as const;

export type Shape = { readonly kind: 'circle'; readonly r: number } | { readonly kind: 'square'; readonly s: number };
function assertNever(x: never): never {
  throw new Error(\`unexpected \${JSON.stringify(x)}\`);
}
export function area(shape: Shape): number {
  switch (shape.kind) {
    case 'circle': return 3 * shape.r * shape.r;
    case 'square': return shape.s * shape.s;
    default: return assertNever(shape);
  }
}
`,
  'packages/api/src/client.test.ts': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { area, can, digest, newId, runBounded } from './client.ts';

test('area covers every shape', () => {
  assert.equal(area({ kind: 'square', s: 3 }), 9);
  assert.equal(area({ kind: 'circle', r: 1 }), 3);
});

test('capabilities decide access', () => {
  assert.equal(can({ capabilities: new Set(['refund.issue']) }, 'refund.issue'), true);
  assert.equal(can({ capabilities: new Set() }, 'refund.issue'), false);
});

test('ids and digests have the expected shape', () => {
  assert.match(newId(), /^[0-9a-f]{32}$/);
  assert.equal(digest('a').length, 64);
});

test('runBounded keeps order', async () => {
  assert.deepEqual(await runBounded([1, 2, 3], 2, async (n) => n * 2), [2, 4, 6]);
});
`,
};
