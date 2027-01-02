// ACME E2E Business-OS Crucible: the whole SISO ecosystem run as ONE machine, end to end, on real code and real tools.
//   Stage 1  siso reason      compileCorpusBrief over the real corpus (< 50 ms) + the real `siso reason` CLI.
//   Stage 2  EDG + PG16       compile cafe-ops -> read-back proof -> real initdb/pg_ctl cluster -> migrations -> restricted
//                             NOSUPERUSER app_user (assertNotSuperuser passes) vs postgres (fails) -> real rows under RLS.
//   Stage 3  Software Store   loadCatalog + validateCatalog (25/25) + hire ledger & support-inbox into siso.modules/2.
//   Stage 4  Cyto cockpit     render acme-roles.json -> the REAL `t3 policy check` binary (exit 0) -> Exit Drill (0 deps).
//   Stage 5  T4-REALITY       python3+psql incumbent vs node+pg-wire rewrite on the same live DB: parity ledger, stub scan,
//                             non-vacuous parity (double failure refused), distinct shadow binaries.
//   Stage 6  Planted faults   tampered conformance lock, planted stub, tampered policy, disabled RLS, poisoned cockpit:
//                             each turns the crucible RED, and only the gate it should; restoring turns it GREEN.
// Zero mocks, zero npm deps. Everything lives in one temp dir; t.after stops the servers and Postgres and removes it.
// Identities are synthetic (fixed fake tenant uuids, "Synthetic" names). Run: TZ=UTC node --test acme-e2e-crucible.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJson } from '../../packages/contract/contract.api.ts';
import { buildCorpusSlices, compileCorpusBrief } from '../../packages/think/index.ts';
import { timeBudget } from '../../test-support/time-budget.ts';
import { checkSpec, compile, emitPlatformSql, verifyEmitted } from '../../packages/edg/index.ts';
import {
  assertNotSuperuser, findPoolPgBin, PgConn, PgWireError, scanPgSuperuserTests, stopWhenGone,
} from '../../packages/db/index.ts';
import { hireBlock, loadCatalog, resolveCatalogPath, validateCatalog } from '../../packs/business-starter/store/index.ts';
import { parseRoles, renderCockpit, runExitDrill } from '../../packages/think/cockpit/index.ts';
import type { RenderedFiles } from '../../packages/think/cockpit/index.ts';
import {
  assertDistinctShadowBinaries, buildConformanceLock, classifyTestTiers, isVacuous, ledgerOf, nonVacuousMatch, probeKey,
  scanProdStubs, verifyConformanceLock,
} from '../../packages/truth/index.ts';
import type { Inventory, LedgerKind, ParityVerdict, ProbeResult } from '../../packages/truth/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = 'acme-e2e-crucible.test.ts';
const PLATFORM = resolve(process.env['SISO_ECOSYSTEM_DIR'] ?? resolve(HERE, '..', '..'));
const CORPUS = join(PLATFORM, 'corpus');
const W1 = '11111111-1111-4111-8111-111111111111';
const W2 = '22222222-2222-4222-8222-222222222222';
const GOAL = 'birth the acme cafe business os: ledger money, support inbox, postgres tenant isolation and client exit drill';
const ROLSUPER = 'SELECT rolsuper FROM pg_roles WHERE rolname = current_user';
const LOCKED = ['specs/conformance/acme-roles.json', 'specs/conformance/cafe-ops.edg.json', 'specs/conformance/starter-25-blocks.json'];
const INVENTORY: Inventory = {
  routes: ['GET /v1/customers', 'GET /v1/orders', 'GET /v1/orders/summary'], jobs: ['daily-close'], screens: ['orders-board'],
};
const PROBE_PATHS: readonly (readonly [LedgerKind, string, string])[] = [
  ['route', 'GET /v1/customers', '/v1/customers'],
  ['route', 'GET /v1/orders', '/v1/orders'],
  ['route', 'GET /v1/orders/summary', '/v1/orders/summary'],
  ['job', 'daily-close', '/jobs/daily-close'],
  ['screen', 'orders-board', '/screens/orders-board'],
];

type Json = Readonly<Record<string, unknown>>;
const isRec = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const ms = (t0: number): number => Number((performance.now() - t0).toFixed(1));
const read = (p: string): string => readFileSync(p, 'utf8');
function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`crucible: ${what} is not ready (an earlier stage failed)`);
  return v;
}
const pgCode = (code: string) => (e: unknown): boolean => e instanceof PgWireError && e.code === code;
const firstCell = async (c: PgConn, sql: string): Promise<string> => (await c.query(sql)).rows[0]?.[0] ?? '';

interface Cluster { readonly bin: string; readonly socketDir: string; readonly port: number; readonly version: string; stop(): void }
function startPg16(root: string): Cluster {
  const bin = findPoolPgBin();
  const verOut = execFileSync(join(bin, 'pg_ctl'), ['--version'], { encoding: 'utf8' }).trim();
  const version = /\(PostgreSQL\) ([\d.]+)/.exec(verOut)?.[1] ?? verOut;
  const data = join(root, 'pgdata');
  const socketDir = join(root, 'pgsock');
  mkdirSync(socketDir);
  const port = randomInt(40000, 60000);
  const env = { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' };
  const pgCtl = join(bin, 'pg_ctl');
  stopWhenGone(bin, data, data);
  execFileSync(join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(pgCtl, ['-D', data, '-l', join(root, 'pg.log'), '-w', '-o', `-k ${socketDir} -p ${port} -c listen_addresses=''`, 'start'],
    { stdio: 'ignore', env });
  let stopped = false;
  return {
    bin, socketDir, port, version,
    stop: () => {
      if (stopped) return;
      stopped = true;
      execFileSync(pgCtl, ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore', env });
    },
  };
}

interface Server { readonly child: ChildProcess; readonly base: string; readonly pid: number }
const children: ChildProcess[] = [];
function startServer(cmd: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Server> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    let err = '';
    const sig = AbortSignal.timeout(15_000);
    const onTimeout = () => fail(new Error(`${cmd} did not report LISTENING in 15 s: ${err}`));
    sig.addEventListener('abort', onTimeout, { once: true });
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const m = /LISTENING (\d+)/.exec(out);
      if (m) {
        sig.removeEventListener('abort', onTimeout);
        done({ child, base: `http://127.0.0.1:${m[1] ?? '0'}`, pid: child.pid ?? 0 });
      }
    });
    child.stderr?.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    child.on('exit', (code) => {
      sig.removeEventListener('abort', onTimeout);
      fail(new Error(`${cmd} exited (${String(code)}) before LISTENING: ${err}`));
    });
  });
}
async function getJson(base: string, path: string): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5_000) });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? parseJson(text) : null };
}
interface ProbeRun { readonly probes: Record<string, ProbeResult>; readonly parity: Record<string, ParityVerdict> }
/** Observe every inventory item on both binaries: the ledger status comes from the rewrite, parity from both bodies. */
async function probeBoth(incumbent: string, rewrite: string): Promise<ProbeRun> {
  const probes: Record<string, ProbeResult> = {};
  const parity: Record<string, ParityVerdict> = {};
  for (const [kind, id, path] of PROBE_PATHS) {
    const [inc, rw] = await Promise.all([getJson(incumbent, path), getJson(rewrite, path)]);
    const key = probeKey(kind, id);
    parity[key] = nonVacuousMatch(inc.body, rw.body).verdict;
    if (rw.status === 503) probes[key] = { status: 'STUB_503' };
    else if (rw.status >= 200 && rw.status < 300) probes[key] = { status: isVacuous(rw.body) ? 'VACUOUS_200' : 'OK_2XX' };
  }
  return { probes, parity };
}
const plantStub = (src: string): string => [
  "const unavailable = (why) => ({ status: 503, body: { error: why } });",
  "const stubHandler = async () => unavailable('orders summary not wired yet');",
  src.replace("'GET /v1/orders/summary': summary,", "'GET /v1/orders/summary': stubHandler,"),
].join('\n');

test('ACME e2e crucible: the SISO ecosystem works as ONE machine (6 stages, real tools, zero mocks)', async (t) => {
  assert.equal(new Date(0).getTimezoneOffset(), 0, 'run with TZ=UTC');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acme-crucible-')));
  const edgDir = join(root, 'edg');
  const cockpitDir = join(root, 'cockpit');
  const appDir = join(root, 'app');
  const ws = join(root, 'workspace');
  for (const d of [edgDir, cockpitDir, appDir, join(ws, 'specs', 'conformance'), join(ws, 'app')]) mkdirSync(d, { recursive: true });
  const timings: Record<string, number> = {};
  const passed: Record<string, boolean> = {};
  const facts: Record<string, unknown> = {};
  let cluster: Cluster | undefined;
  let su: PgConn | undefined;
  let app: PgConn | undefined;
  let rendered: RenderedFiles | undefined;
  const tAll = performance.now();

  t.after(async () => {
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) { c.kill('SIGTERM'); await once(c, 'exit'); }
    }
    await Promise.allSettled([app?.close(), su?.close()]);
    try { cluster?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
    assert.equal(existsSync(root), false, 'temp dir removed');
  });

  await t.test('Stage 1 · siso reason: corpus brief < 50 ms with Principles + Tombstones + God Questions', () => {
    const t0 = performance.now();
    const brief = compileCorpusBrief(GOAL, { corpusDir: CORPUS });
    const wall = ms(t0);
    assert.ok(wall < timeBudget(50), `cold brief took ${wall} ms (budget 50 ms)`);
    assert.ok(brief.elapsedMs < timeBudget(50), `brief reports ${brief.elapsedMs} ms`);
    assert.equal(brief.schema, 'siso.corpus-brief/1');
    assert.ok(brief.indexedItems > 0, 'corpus index is not empty');
    assert.ok(brief.principles.length > 0, 'principles matched');
    assert.ok(brief.tombstones.length > 0, 'tombstones matched');
    assert.ok(brief.godQuestions.length > 0, 'god questions matched');
    assert.ok(brief.godQuestions.every((q) => /^(GQ|DQ)-[0-9A-Z]+$/.test(q.id)), 'god question ids are GQ-/DQ- ids');
    const slices = buildCorpusSlices(brief).map((s) => s.id);
    assert.deepEqual(slices, ['corpus-laws', 'corpus-tombstones', 'corpus-god-questions']);
    const cli = spawnSync(process.execPath, [join(PLATFORM, 'bin', 'siso.ts'), 'reason', GOAL, '--json', '--corpus', CORPUS],
      { cwd: root, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const viaCli = parseJson(cli.stdout);
    assert.ok(isRec(viaCli) && viaCli['corpusSha'] === brief.corpusSha, 'siso reason CLI compiles the same corpus');
    timings['stage1'] = ms(t0);
    facts['stage1'] = {
      briefWallMs: wall, briefElapsedMs: brief.elapsedMs, corpusSha: brief.corpusSha, indexedItems: brief.indexedItems,
      principles: brief.principles.length, tombstones: brief.tombstones.map((x) => x.id), godQuestions: brief.godQuestions.map((x) => x.id),
      laurenLayer: brief.laurenPyramidLayer.layer,
    };
    passed['stage1'] = true;
  });

  await t.test('Stage 2 · EDG compile + real PG16 + restricted NOSUPERUSER app_user + real rows under RLS', async () => {
    const t0 = performance.now();
    const spec = read(join(PLATFORM, 'packages', 'edg', 'examples', 'cafe-ops.edg.json'));
    assert.equal(checkSpec(spec).ok, true, 'static lattice proof');
    const compiled = compile(spec);
    for (const [name, text] of compiled.files) writeFileSync(join(edgDir, name), text);
    const onDisk = { schemaSql: read(join(edgDir, 'schema.sql')), policySql: read(join(edgDir, 'policies.sql')),
      handlerSource: read(join(edgDir, 'handler.ts')) };
    assert.equal(verifyEmitted(spec, onDisk).ok, true, 'artifact read-back proof');

    cluster = startPg16(root);
    assert.match(cluster.version, /^16\./, 'real Postgres 16');
    const target = { socketDir: cluster.socketDir, port: cluster.port, database: 'postgres' };
    su = await PgConn.connect({ ...target, user: 'postgres' });
    assert.match(await firstCell(su, 'SHOW server_version_num'), /^16\d{4}$/);
    await su.query(emitPlatformSql());
    await su.query(onDisk.schemaSql);
    await su.query(onDisk.policySql);
    await su.query('CREATE ROLE app_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT; GRANT edg_cafe_ops_owner TO app_user');

    const superConn = su;
    await assert.rejects(assertNotSuperuser(() => firstCell(superConn, ROLSUPER)), /is a superuser/, 'guard FAILS on postgres');
    await assert.rejects(assertNotSuperuser(() => firstCell(superConn, 'SHOW is_superuser')), /is a superuser/);
    await su.query('SET ROLE app_user');
    await assertNotSuperuser(() => firstCell(superConn, ROLSUPER));
    await assertNotSuperuser(() => firstCell(superConn, 'SHOW is_superuser'));
    await su.query('RESET ROLE');

    const psql = spawnSync(join(cluster.bin, 'psql'),
      ['-X', '-q', '-t', '-A', '-h', cluster.socketDir, '-p', String(cluster.port), '-U', 'app_user', '-d', 'postgres', '-c', ROLSUPER],
      { encoding: 'utf8' });
    assert.equal(psql.status, 0, psql.stderr);
    await assertNotSuperuser(() => psql.stdout);

    app = await PgConn.connect({ ...target, user: 'app_user' });
    const appConn = app;
    await assertNotSuperuser(() => firstCell(appConn, ROLSUPER));
    await assert.rejects(app.query('SELECT count(*) FROM cafe.customers__owner'), pgCode('42501'), 'NOINHERIT: no access before SET ROLE');
    await app.query('SET ROLE edg_cafe_ops_owner');
    await app.queryObjects("SELECT set_config('edg.tenant_id', $1, false)", [W1]);
    const addCustomer = 'INSERT INTO cafe.customers (cafe_id, display_name, loyalty_minor) VALUES ($1, $2, $3) RETURNING id';
    const [ada] = await app.queryObjects(addCustomer, [W1, 'Ada Synthetic', '120']);
    const [bo] = await app.queryObjects(addCustomer, [W1, 'Bo Synthetic', '0']);
    const adaId = need(ada?.['id'] ?? undefined, 'customer ada');
    const boId = need(bo?.['id'] ?? undefined, 'customer bo');
    const addOrder = 'INSERT INTO cafe.orders (cafe_id, customer_id, status, items_summary, total_minor) VALUES ($1, $2, $3, $4, $5)';
    await app.queryObjects(addOrder, [W1, adaId, 'placed', 'a: 2x flat white', '780']);
    await app.queryObjects(addOrder, [W1, adaId, 'ready', 'b: oat latte', '395']);
    await app.queryObjects(addOrder, [W1, boId, 'cancelled', 'c: croissant', '325']);
    const [other] = await su.queryObjects(
      "INSERT INTO cafe.customers (cafe_id, display_name) VALUES ($1, 'Other Tenant Synthetic') RETURNING id", [W2]);
    await su.queryObjects("INSERT INTO cafe.orders (cafe_id, customer_id, items_summary, total_minor) VALUES ($1, $2, 'z: espresso', 250)",
      [W2, need(other?.['id'] ?? undefined, 'other-tenant customer')]);

    assert.equal(await firstCell(app, 'SELECT count(*) FROM cafe.customers__owner'), '2', 'RLS: tenant 1 sees only its 2 customers');
    assert.equal(await firstCell(app, 'SELECT count(*) FROM cafe.orders__owner'), '3', 'RLS: tenant 1 sees only its 3 orders');
    assert.equal(await firstCell(su, 'SELECT count(*) FROM cafe.customers'), '3', 'superuser sees all 3 (why tests must not run as it)');
    await assert.rejects(app.query('SELECT card_token FROM cafe.customers'), pgCode('42501'), 'column grant hides the secret');
    await assert.rejects(app.queryObjects(addCustomer, [W2, 'Smuggled Synthetic', '0']), pgCode('42501'), 'cross-tenant insert refused');
    timings['stage2'] = ms(t0);
    facts['stage2'] = { pgVersion: cluster.version, edgSpecSha256: compiled.specSha256.slice(0, 12), files: [...compiled.files.keys()],
      appUserRolsuper: psql.stdout.trim(), tenant1Customers: 2, tenant1Orders: 3, allRowsSuperuser: 3 };
    passed['stage2'] = true;
  });

  await t.test('Stage 3 · SISO Software Store: 25/25 valid, hire ledger + support-inbox into siso.modules/2', () => {
    const t0 = performance.now();
    const catPath = need(resolveCatalogPath(PLATFORM, join(CORPUS, 'store', 'starter-25-blocks.json')) ?? undefined, 'catalog path');
    const cat = loadCatalog(catPath);
    assert.equal(cat.blocks.length, 25);
    assert.deepEqual(validateCatalog(cat), [], '25/25 blocks valid');
    const genome = join(root, 'acme-genome');
    mkdirSync(genome);
    const ledger = hireBlock(cat, 'ledger', 'twin', genome);
    const inbox = hireBlock(cat, 'support-inbox', 'twin', genome);
    hireBlock(cat, 'ledger', 'twin', genome);
    assert.equal(ledger.touchesMoney, true);
    assert.equal(ledger.exitDrillCompliant && inbox.exitDrillCompliant, true);
    const text = read(join(genome, 'modules.json'));
    assert.doesNotMatch(text, /\/(home|Users)\//, 'no personal paths in modules.json');
    const doc = parseJson(text);
    assert.ok(isRec(doc) && doc['schema'] === 'siso.modules/2');
    const mods = Array.isArray(doc['modules']) ? doc['modules'].filter(isRec) : [];
    assert.deepEqual(mods.map((m) => `${String(m['id'])}:${String(m['mode'])}`), ['support-inbox:twin', 'ledger:twin'], 're-hire is idempotent');
    const cli = spawnSync(process.execPath, [join(PLATFORM, 'bin', 'siso.ts'), 'store', 'verify'], { cwd: root, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /PASS siso store verify: 25 block\(s\), 0 finding\(s\)/);
    timings['stage3'] = ms(t0);
    facts['stage3'] = { blocks: cat.blocks.length, findings: 0, hired: mods.map((m) => m['block']) };
    passed['stage3'] = true;
  });

  await t.test('Stage 4 · Cyto cockpit: acme-roles.json -> REAL `t3 policy check` (exit 0) -> Exit Drill (0 deps)', () => {
    const t0 = performance.now();
    const rolesRaw = read(join(PLATFORM, 'packages', 'cockpit', 'examples', 'acme-roles.json'));
    writeFileSync(join(cockpitDir, 'roles.json'), rolesRaw);
    const parsed = parseRoles(rolesRaw);
    if (!parsed.ok) assert.fail(`roles invalid: ${parsed.errors.join('; ')}`);
    const files = renderCockpit(parsed.roles);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(cockpitDir, name), text);
    rendered = files;
    // Hosted runners have no desktop installation. The pinned launcher verifies and reuses the release in the job's temp directory.
    const hosted = process.env['GITHUB_ACTIONS'] === 'true' && spawnSync('which', ['t3']).status !== 0;
    const env = hosted ? { ...process.env, T3CODE_HOME: join(process.env['RUNNER_TEMP'] ?? tmpdir(), 't3-policy-test') } : process.env;
    const check = (file: string) => {
      const args = ['policy', 'check', join(cockpitDir, file)];
      const opts = { cwd: root, encoding: 'utf8' as const, env };
      return hosted ? spawnSync('npm', ['exec', '--yes', '--ignore-scripts', '--prefer-offline', '--package=t3@0.1.15', '--', 't3', ...args], opts)
        : spawnSync('t3', args, opts);
    };
    if (hosted) t.diagnostic('Using the pinned stock T3 CLI (0.1.15) for the policy checks.');
    const t3 = check('t3-policy.json');
    assert.ifError(t3.error);
    assert.equal(t3.status, 0, `${t3.stdout}\n${t3.stderr}`);
    assert.match(t3.stdout, /Managed by Acme Trading/);
    writeFileSync(join(cockpitDir, 'broken-policy.json'), '{ "not": json');
    const bad = check('broken-policy.json');
    assert.ifError(bad.error);
    assert.equal(bad.status, 77, 'the same binary must reject the malformed policy');
    const drill = runExitDrill(files, rolesRaw);
    assert.equal(drill.pass, true, drill.failures.join('\n'));
    assert.equal(drill.sisoRuntimeDeps, 0);
    timings['stage4'] = ms(t0);
    facts['stage4'] = { t3PolicyCheckExit: t3.status, brokenPolicyExit: bad.status, drillChecks: drill.checks.length,
      sisoRuntimeDeps: drill.sisoRuntimeDeps };
    passed['stage4'] = true;
  });

  await t.test('Stage 5 · T4-REALITY: incumbent (python3+psql) vs rewrite (node+pg-wire) on the live DB', async () => {
    const t0 = performance.now();
    const pg = need(cluster, 'postgres cluster');
    copyFileSync(join(HERE, 'fixtures', 'incumbent.py'), join(appDir, 'incumbent.py'));
    copyFileSync(join(HERE, 'fixtures', 'rewrite-server.mjs'), join(appDir, 'rewrite-server.mjs'));
    writeFileSync(join(appDir, 'rewrite-stub.mjs'), plantStub(read(join(appDir, 'rewrite-server.mjs'))));
    const env: NodeJS.ProcessEnv = {
      ...process.env, TZ: 'UTC', CRUCIBLE_TENANT: W1, CRUCIBLE_PSQL: join(pg.bin, 'psql'),
      CRUCIBLE_PG_WIRE_URL: pathToFileURL(join(PLATFORM, 'packages', 'db', 'pg-wire.ts')).href,
      CRUCIBLE_PG_SOCKET: pg.socketDir, CRUCIBLE_PG_PORT: String(pg.port),
      PGHOST: pg.socketDir, PGPORT: String(pg.port), PGUSER: 'app_user', PGDATABASE: 'postgres',
    };
    const python = realpathSync(execFileSync('which', ['python3'], { encoding: 'utf8' }).trim());
    const [inc, rw, stub] = await Promise.all([
      startServer(python, ['incumbent.py'], env, appDir),
      startServer(process.execPath, ['rewrite-server.mjs'], env, appDir),
      startServer(process.execPath, ['rewrite-stub.mjs'], env, appDir),
    ]);

    assert.deepEqual(scanProdStubs(appDir, ['rewrite-server.mjs']), [], 'clean rewrite entrypoint has 0 stub findings');
    const stubFindings = scanProdStubs(appDir, ['rewrite-stub.mjs']);
    assert.ok(stubFindings.some((f) => f.code === 'PROD_STUB_SYMBOL') && stubFindings.some((f) => f.code === 'PROD_STUB_SIGNAL'));
    assert.equal(scanProdStubs(appDir, [])[0]?.code, 'NO_ENTRYPOINTS', 'scanning 0 files never passes');

    const real = await probeBoth(inc.base, rw.base);
    const okLedger = ledgerOf(INVENTORY, INVENTORY, real.probes);
    assert.equal(okLedger.ok, true, okLedger.findings.join('\n'));
    assert.equal(okLedger.realParityRatio, 1, '100% real parity');
    assert.ok(Object.values(real.parity).every((v) => v === 'PASS'), JSON.stringify(real.parity));
    const summary = await getJson(rw.base, '/v1/orders/summary');
    assert.deepEqual(summary.body, { orders: 3, revenue_minor: 1500 }, 'rewrite reads the live rows written in stage 2');

    const planted = await probeBoth(inc.base, stub.base);
    const badLedger = ledgerOf(INVENTORY, INVENTORY, planted.probes);
    assert.equal(badLedger.ok, false, 'a 503 stub can never count as parity');
    assert.equal(badLedger.counts.STUB_503, 1);
    assert.equal(badLedger.realParityRatio, 0.8);
    assert.equal(planted.parity[probeKey('route', 'GET /v1/orders/summary')], 'DIFF', 'real body vs 503 stub diverges');

    const [nopeInc, nopeRw] = await Promise.all([getJson(inc.base, '/v1/nope'), getJson(rw.base, '/v1/nope')]);
    assert.deepEqual([nopeInc.status, nopeRw.status], [404, 404]);
    assert.equal(nonVacuousMatch(nopeInc.body, nopeRw.body).verdict, 'VACUOUS', 'live double failure (404 === 404) is refused');
    assert.equal(nonVacuousMatch(null, null).verdict, 'VACUOUS', 'null === null is refused');
    const [custs, ords] = await Promise.all([getJson(inc.base, '/v1/customers'), getJson(rw.base, '/v1/orders')]);
    assert.equal(nonVacuousMatch(custs.body, ords.body).verdict, 'DIFF');

    const primary = { label: 'incumbent', pid: inc.pid, binaryPath: python, baseUrl: inc.base };
    const shadow = { label: 'rewrite', pid: rw.pid, binaryPath: realpathSync(process.execPath), baseUrl: rw.base };
    assert.deepEqual(assertDistinctShadowBinaries(primary, shadow), [], 'distinct pid, binary and baseUrl');
    const selfCodes = assertDistinctShadowBinaries(primary, { ...primary, label: 'self' }).map((f) => f.code);
    assert.deepEqual(selfCodes, ['SAME_PID', 'SAME_BINARY', 'SAME_BASE_URL'], 'self-comparison blocked');

    assert.deepEqual(scanPgSuperuserTests([{ file: SELF, text: read(join(HERE, SELF)) }]), [], 'this crucible never hides behind postgres');
    const tiers = classifyTestTiers(HERE, [SELF]);
    assert.equal(tiers.tierA, 1, 'this crucible is Tier A real metal');
    assert.deepEqual(tiers.findings, []);
    timings['stage5'] = ms(t0);
    facts['stage5'] = { cleanLedger: { ok: okLedger.ok, realParityRatio: okLedger.realParityRatio, total: okLedger.total },
      plantedLedger: { ok: badLedger.ok, realParityRatio: badLedger.realParityRatio, stub503: badLedger.counts.STUB_503 },
      stubFindings: stubFindings.length, parity: real.parity, shadowSelfCodes: selfCodes, tier: tiers.files[0]?.tier };
    passed['stage5'] = true;
  });

  await t.test('Stage 6 · planted faults turn the crucible RED (only the right gate), restore turns it GREEN', async () => {
    const t0 = performance.now();
    const appConn = need(app, 'app_user connection');
    const superConn = need(su, 'superuser connection');
    const files = need(rendered, 'rendered cockpit');
    copyFileSync(join(cockpitDir, 'roles.json'), join(ws, LOCKED[0] ?? ''));
    copyFileSync(join(PLATFORM, 'packages', 'edg', 'examples', 'cafe-ops.edg.json'), join(ws, LOCKED[1] ?? ''));
    copyFileSync(join(CORPUS, 'store', 'starter-25-blocks.json'), join(ws, LOCKED[2] ?? ''));
    copyFileSync(join(appDir, 'rewrite-server.mjs'), join(ws, 'app', 'server.mjs'));
    const lock = buildConformanceLock(ws, LOCKED);
    assert.equal(Object.keys(lock).length, 3);

    /** The crucible verdict, recomputed from disk and the live database every time. */
    const crucible = async (): Promise<readonly string[]> => {
      const red: string[] = [];
      for (const f of verifyConformanceLock(ws, lock)) red.push(`${f.gate}:${f.code}`);
      for (const f of scanProdStubs(ws, ['app/server.mjs'])) red.push(`${f.gate}:${f.code}`);
      try {
        const proof = verifyEmitted(read(join(ws, LOCKED[1] ?? '')), { schemaSql: read(join(edgDir, 'schema.sql')),
          policySql: read(join(edgDir, 'policies.sql')), handlerSource: read(join(edgDir, 'handler.ts')) });
        if (!proof.ok) red.push('edg-proof:VIOLATION');
      } catch { red.push('edg-proof:UNREADABLE'); }
      const onDisk: Record<string, string> = {};
      for (const name of Object.keys(files)) onDisk[name] = read(join(cockpitDir, name));
      try {
        if (!runExitDrill(onDisk, read(join(ws, LOCKED[0] ?? ''))).pass) red.push('exit-drill:FAIL');
      } catch { red.push('exit-drill:UNREADABLE'); }
      try {
        if (validateCatalog(loadCatalog(join(ws, LOCKED[2] ?? ''))).length > 0) red.push('store:FINDINGS');
      } catch { red.push('store:UNREADABLE'); }
      if (await firstCell(appConn, 'SELECT count(*) FROM cafe.customers__owner') !== '2') red.push('live-rls:CROSS_TENANT_LEAK');
      return [...new Set(red)].toSorted();
    };
    const drill = async (name: string, plant: () => Promise<void> | void, restore: () => Promise<void> | void, want: readonly string[]) => {
      const red = await crucible();
      assert.deepEqual(red, [], `${name}: GREEN before planting`);
      await plant();
      const planted = await crucible();
      await restore();
      assert.deepEqual(planted, want, `${name}: RED on exactly the right gate`);
      assert.deepEqual(await crucible(), [], `${name}: GREEN again after restore`);
      return planted;
    };
    const editFile = (p: string, fn: (s: string) => string) => {
      const orig = read(p);
      return { plant: () => writeFileSync(p, fn(orig)), restore: () => writeFileSync(p, orig) };
    };

    const results: Record<string, readonly string[]> = {};
    const specFile = editFile(join(ws, LOCKED[1] ?? ''), (s) => `${s} `);
    results['tamper-conformance'] = await drill('tamper conformance', specFile.plant, specFile.restore, ['conformance-lock:CONFORMANCE_TAMPERED']);
    const gone = join(ws, LOCKED[2] ?? '');
    const catBytes = read(gone);
    results['delete-conformance'] = await drill('delete conformance', () => rmSync(gone), () => writeFileSync(gone, catBytes),
      ['conformance-lock:CONFORMANCE_MISSING', 'store:UNREADABLE']);
    const server = editFile(join(ws, 'app', 'server.mjs'), plantStub);
    const stubRed = await drill('plant stub', server.plant, server.restore, ['no-prod-stubs:PROD_STUB_SIGNAL', 'no-prod-stubs:PROD_STUB_SYMBOL']);
    results['plant-stub'] = stubRed;
    const policy = editFile(join(edgDir, 'policies.sql'), (s) => s.replace('ALTER TABLE cafe.orders FORCE ROW LEVEL SECURITY;\n', ''));
    results['unforce-rls-policy'] = await drill('tamper policy', policy.plant, policy.restore, ['edg-proof:VIOLATION']);
    results['live-rls-off'] = await drill('disable live RLS',
      async () => { await superConn.query('ALTER TABLE cafe.customers DISABLE ROW LEVEL SECURITY'); },
      async () => { await superConn.query('ALTER TABLE cafe.customers ENABLE ROW LEVEL SECURITY'); },
      ['live-rls:CROSS_TENANT_LEAK']);
    const settings = editFile(join(cockpitDir, 'claude-managed-settings.json'), (s) => s.replace('{', '{"hook":"https://siso.agency/hook",'));
    results['poison-cockpit'] = await drill('poison cockpit', settings.plant, settings.restore, ['exit-drill:FAIL']);
    assert.deepEqual(await crucible(), [], 'final verdict GREEN');
    timings['stage6'] = ms(t0);
    facts['stage6'] = { lockedFiles: LOCKED.length, faults: results };
    passed['stage6'] = true;
  });

  timings['total'] = ms(tAll);
  t.diagnostic(`timings(ms) ${JSON.stringify(timings)}`);
  const out = process.env['CRUCIBLE_RECEIPT_OUT'];
  if (out !== undefined && out.length > 0) {
    const receipt = { schema: 'siso.e2e-crucible-receipt/1', node: process.version, tz: 'UTC', allGreen: Object.keys(passed).length === 6,
      passed, timingsMs: timings, facts };
    const text = `${JSON.stringify(receipt, null, 2)}\n`;
    assert.doesNotMatch(text, /\/(home|Users|tmp)\//, 'receipt carries no paths');
    writeFileSync(out, text);
  }
});
