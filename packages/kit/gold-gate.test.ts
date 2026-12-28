// gold-gate.test: proves Wave-1 industry-gold checks run automatically across ANY client repo via siso-kit doctor & gold,
// catch planted bugs (AGPL dep, auth-table migration wipe, bad SQL lock, unpinned CI workflow), pass on clean twins, and
// fail closed (exit 2) when a required binary is absent or nothing is selected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { multistreamVaccines } from '../vaccines/index.ts';
import { loadRepoConfig } from '../gates/index.ts';
import { runTs } from '../../test-support/support.ts';
import { goldNotConfigured, readGoldConfig, runGoldGate, runStaticGoldChecks } from './gold-gate.ts';
import { doctor, main as kitMain } from './kit.ts';

function mkClientRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-gold-client-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

const CLEAN_MIG = "BEGIN;\nSET LOCAL lock_timeout = '3s';\nSET LOCAL statement_timeout = '60s';\nCREATE TABLE app.notes (id uuid PRIMARY KEY);\nCOMMIT;\n";
const BAD_AUTH_MIG = "BEGIN;\nDELETE FROM auth.sessions;\nCOMMIT;\n";
const CLEAN_WF = [
  'name: ci', 'on:', '  push:', '    branches: [main]', 'permissions: {}',
  'jobs:', '  test:', '    runs-on: ubuntu-24.04', '    permissions:', '      contents: read',
  '    steps:', '      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683',
  '        with:', '          persist-credentials: false', '      - run: echo ok', '',
].join('\n');

/** pgfence and squawk as scripts that find nothing, for the cases about which tracks run. The first runGoldGate case runs the real two. */
function toldSqlTools(dir: string): NodeJS.ProcessEnv {
  const pgfence = join(dir, '.out/pgfence'), squawk = join(dir, '.out/squawk');
  mkdirSync(join(dir, '.out'), { recursive: true });
  const report = JSON.stringify({ coverage: { dynamicStatements: 0 }, results: [{ filePath: 'x', checks: [], policyViolations: [], maxRisk: 'LOW' }] });
  for (const [file, says] of [[pgfence, report], [squawk, '[]']] as const) {
    writeFileSync(file, `#!/bin/sh\necho "\${0##*/}" >> '${join(dir, '.out/ran')}'\nprintf '%s' '${says}'\n`, { mode: 0o755 });
  }
  return { ...process.env, PGFENCE: pgfence, SQUAWK: squawk };
}
const ran = (dir: string): string => readFileSync(join(dir, '.out/ran'), 'utf8');

test('runStaticGoldChecks catches planted AGPL dep and auth-table migration wipe on a client repo', () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-client', dependencies: { 'unleash-server': '5.0.0' } }),
    'db/migrations/0001_wipe.sql': BAD_AUTH_MIG,
  });
  try {
    const f = runStaticGoldChecks(dir, '2026-12-11');
    assert.ok(f.some((x) => x.rule === 'gold/license-deny'), `expected license finding, got ${JSON.stringify(f)}`);
    assert.ok(f.some((x) => x.rule.startsWith('gold/sql-guard/')), `expected sql guard finding, got ${JSON.stringify(f)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runStaticGoldChecks passes on a clean client repo with permissive deps and safe additive migration', () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-clean', dependencies: { zod: '4.0.0' } }),
    'db/migrations/0001_init.sql': CLEAN_MIG,
  });
  try {
    assert.deepEqual(runStaticGoldChecks(dir, '2026-12-11'), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runGoldGate runs real pgfence+squawk SQL gate and CI supply gate on a clean client repo and fails closed when binary missing', async () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-clean', dependencies: { zod: '4.0.0' } }),
    'db/migrations/0001_init.sql': CLEAN_MIG,
    '.github/workflows/ci.yml': CLEAN_WF,
    'gates.config.json': JSON.stringify({ gold: { sql: true, ci: true, csp: ["default-src 'self'; object-src 'none'; frame-ancestors 'none'"] } }),
  });
  try {
    const ok = await runGoldGate(dir, { today: '2026-12-11' });
    assert.equal(ok.exit, 0, `expected green gold gate: ${JSON.stringify(ok)}`);
    assert.ok(ok.checked >= 3, `expected >=3 checked items, got ${ok.checked}`);

    const missing = await runGoldGate(dir, { sql: true, env: { PATH: '/nonexistent' } });
    assert.equal(missing.exit, 2, 'missing pgfence/squawk must fail closed with exit 2');
    assert.ok(missing.problems.length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runGoldGate explicit track flags scope execution without running unrequested configured tracks', async () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-scoped', dependencies: { zod: '4.0.0' } }),
    'db/migrations/0001_init.sql': CLEAN_MIG,
    'gates.config.json': JSON.stringify({
      gold: {
        sql: true,
        api: { headSpec: 'missing-openapi.json', v2Url: 'http://127.0.0.1:9', v3Url: 'http://127.0.0.1:9' },
        ui: { url: 'http://127.0.0.1:9' },
      },
    }),
  });
  try {
    const onlyLicense = await runGoldGate(dir, { license: true, today: '2026-12-11' });
    assert.equal(onlyLicense.exit, 0, `expected --license to ignore unrequested api/ui: ${JSON.stringify(onlyLicense)}`);
    const onlyStrangler = await runGoldGate(dir, { strangler: true, today: '2026-12-11' });
    assert.equal(onlyStrangler.exit, 0, `expected --strangler alone to succeed: ${JSON.stringify(onlyStrangler)}`);
    const onlySql = await runGoldGate(dir, { sql: true, today: '2026-12-11', env: toldSqlTools(dir) });
    assert.equal(onlySql.exit, 0, `expected --sql to ignore unrequested api/ui: ${JSON.stringify(onlySql)}`);
    assert.equal(ran(dir), 'pgfence\nsquawk\n', '--sql runs both tools');
    const onlyApi = await runGoldGate(dir, { api: true, today: '2026-12-11' });
    assert.equal(onlyApi.exit, 2, 'explicit --api must run configured api track and fail on missing spec');
    const onlyUi = await runGoldGate(dir, { ui: true, env: { PATH: '/nonexistent' } });
    assert.equal(onlyUi.exit, 2, 'explicit --ui must run configured ui track and fail closed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('kit CLI gold runs the track its flag names and no other', async () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-flags' }),
    'gates.config.json': JSON.stringify({ gold: { csp: ["script-src 'unsafe-inline' *"] } }),
  });
  try {
    assert.equal(await kitMain(['gold', dir, '--ui']), 1, 'the header is a finding of the ui track');
    assert.equal(await kitMain(['gold', dir, '--license']), 0, 'the header is no matter of the license track');
    assert.equal(await kitMain(['gold', dir, '--api']), 2, 'no api is configured: nothing ran, and the ui track is not run in its place');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runGoldGate fails closed (exit 2) when nothing is configured or selected, and kit CLI gold verb returns 0 on clean repo', async (t) => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-empty' }),
    'db/migrations/0001_init.sql': CLEAN_MIG,
  });
  try {
    const empty = await runGoldGate(dir);
    assert.equal(empty.exit, 2);
    const { PGFENCE, SQUAWK } = toldSqlTools(dir), before = { PGFENCE: process.env['PGFENCE'], SQUAWK: process.env['SQUAWK'] };
    t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    Object.assign(process.env, { PGFENCE, SQUAWK });
    const code = await kitMain(['gold', dir, '--sql', '--license', '--json']);
    assert.deepEqual([code, ran(dir)], [0, 'pgfence\nsquawk\n']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('gold/not-configured: migrations or web code with no "gold" block warn (doctor too); a configured repo stays clean', async () => {
  const bare = JSON.stringify({ exclude: ['node_modules/**'] });
  const dir = mkClientRepo({ 'gates.config.json': bare, 'db/migrations/0001_init.sql': CLEAN_MIG, 'apps/api/server.ts': 'export {};\n' });
  try {
    const [w, ...rest] = goldNotConfigured(dir);
    assert.equal(rest.length, 0);
    assert.equal(w?.rule, 'gold/not-configured');
    assert.equal(w?.severity, 'warn');
    assert.equal(w?.file, 'gates.config.json');
    assert.match(w?.message ?? '', /SQL migrations and web\/API code but no "gold" block/);
    assert.match(w?.fix ?? '', /"gold": \{ sql, ci, api, ui \}/);
    const found = await doctor(dir, { today: '2026-12-11' });
    assert.ok(found.some((f) => f.rule === 'gold/not-configured'), `doctor must surface it: ${found.map((f) => f.rule).join(', ')}`);
    writeFileSync(join(dir, 'kit.lock'), '{}\n');
    assert.equal(goldNotConfigured(dir)[0]?.file, 'gates.local.json', 'a stamped repo is pointed at its own gates.local.json');
    writeFileSync(join(dir, 'gates.local.json'), JSON.stringify({ gold: { sql: true, api: { headSpec: 'openapi.json' } } }));
    assert.deepEqual(goldNotConfigured(dir), []);
    assert.equal(readGoldConfig(dir).sql, true);
    assert.deepEqual(loadRepoConfig(dir).gold, { sql: true, api: { headSpec: 'openapi.json' } }, 'the gates engine accepts a local gold block');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const clean = mkClientRepo({ 'gates.config.json': JSON.stringify({ gold: { sql: true } }), 'db/migrations/0001_init.sql': CLEAN_MIG });
  const quiet = mkClientRepo({ 'gates.config.json': bare, 'README.md': '# docs only\n' });
  const webOnly = mkClientRepo({ 'gates.config.json': bare, 'src/App.tsx': 'export const App = 1;\n' });
  try {
    assert.match(goldNotConfigured(webOnly)[0]?.fix ?? '', /"gold": \{ ci, api, ui \}/, 'web code alone is enough to warn');
    assert.deepEqual(goldNotConfigured(clean), []);
    assert.deepEqual(loadRepoConfig(clean).gold, { sql: true }, 'the gates engine accepts gates.config.json gold');
    assert.deepEqual(goldNotConfigured(quiet), [], 'no migrations and no web code: nothing to fuzz');
  } finally { for (const d of [clean, quiet, webOnly]) rmSync(d, { recursive: true, force: true }); }
});

test('doctor --today is the day a rewrite\'s override is judged on', () => {
  const override = { rewrite: 'billing-v2', reason: 'legacy vendor API shuts down on the 20th', owner: 'payments-lead',
    expiresAt: '2041-03-09', exitGate: 'npm test' };
  const dir = mkClientRepo({
    'rewrite.json': JSON.stringify({ schema: 'siso.rewrite/1',
      rewrites: [{ id: 'billing-v2', legacy: 'src/old', replacement: 'src/new', strategy: 'big-bang' }] }),
    'rewrite-override.json': JSON.stringify({ schema: 'siso.rewrite-override/1', overrides: [override] }),
  });
  try {
    const rules = (today: string): string[] =>
      runTs('bin/siso-kit.ts', ['doctor', dir, '--today', today]).stdout.match(/gold\/strangler\/override\/[\w-]+/g) ?? [];
    assert.deepEqual([rules('2041-03-09'), rules('2041-03-10')], [[], ['gold/strangler/override/expired']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runStaticGoldChecks reuses an explicit repoList instead of re-walking repoFiles', () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-list', dependencies: { 'unleash-server': '5.0.0' } }),
    'db/migrations/0001_init.sql': CLEAN_MIG,
  });
  try {
    assert.deepEqual(
      runStaticGoldChecks(dir, '2026-12-11', ['package.json', 'db/migrations/0001_init.sql']),
      runStaticGoldChecks(dir, '2026-12-11'),
    );
    assert.deepEqual(
      runStaticGoldChecks(dir, '2026-12-11', ['db/migrations/0001_init.sql']),
      [],
      'omitting package.json from repoList must skip reading it (no hidden repoFiles walk)',
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runGoldGate starts ci supply gate before synchronous sql checks and keeps sql-before-ci finding order', async () => {
  const dir = mkClientRepo({
    'package.json': JSON.stringify({ name: 'demo-overlap', dependencies: { zod: '4.0.0' } }),
    'db/migrations/0001_init.sql': CLEAN_MIG,
    '.github/workflows/ci.yml': CLEAN_WF,
    'gates.config.json': JSON.stringify({ gold: { sql: true, ci: true } }),
  });
  const aux = mkdtempSync(join(tmpdir(), 'siso-gold-aux-'));
  try {
    const binDir = join(aux, 'fake-bin');
    const fifo = join(aux, 'ci-started');
    mkdirSync(binDir, { recursive: true });
    execFileSync('mkfifo', [fifo]);
    const pgReport = JSON.stringify({
      coverage: { dynamicStatements: 0 },
      results: [{ filePath: 'db/migrations/0001_init.sql', checks: [], policyViolations: [], maxRisk: 'LOW' }],
    });
    const sqFinding = JSON.stringify([
      { rule_name: 'require-concurrent-index-creation', file: 'db/migrations/0001_init.sql', line: 1, message: 'planted sql finding' },
    ]);
    const scripts: ReadonlyArray<readonly [string, string]> = [
      ['pgfence', [
        '#!/usr/bin/env bash',
        `read -r -t 3 ready < '${fifo}' || { echo 'ci task did not start before sql check' >&2; exit 2; }`,
        '[ "$ready" = "ready" ] || exit 2',
        `printf '%s' '${pgReport}'`,
      ].join('\n') + '\n'],
      ['squawk', `#!/bin/sh\nprintf '%s' '${sqFinding}'\nexit 1\n`],
      ['actionlint', `#!/bin/sh\nprintf 'ready\\n' > '${fifo}'\nprintf '.github/workflows/ci.yml:1:1: planted ci finding\\n'\nexit 1\n`],
      ['zizmor', '#!/bin/sh\nexit 0\n'],
      ['dotenv-linter', '#!/bin/sh\nexit 0\n'],
      ['betterleaks', '#!/bin/sh\nif [ "$1" = "version" ]; then echo "betterleaks 0.0.0"; exit 0; fi\nexit 0\n'],
    ];
    for (const [name, body] of scripts) writeFileSync(join(binDir, name), body, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      PGFENCE: join(binDir, 'pgfence'),
      SQUAWK: join(binDir, 'squawk'),
      SISO_GATES_NO_CACHE: '1',
      XDG_CACHE_HOME: join(aux, 'cache'),
    };
    const r = await runGoldGate(dir, { today: '2026-12-27', env });
    assert.equal(r.exit, 1, `expected findings exit 1, got ${JSON.stringify(r)}`);
    assert.deepEqual(r.problems, []);
    const rules = r.findings.map((f) => f.rule);
    const sqlIdx = rules.indexOf('gold/sql/squawk/require-concurrent-index-creation');
    const ciIdx = rules.indexOf('gold/ci/actionlint');
    assert.ok(sqlIdx >= 0 && ciIdx > sqlIdx, `expected sql finding before ci finding, got ${JSON.stringify(rules)}`);
    assert.equal(r.checked, 6, '1 sql + 1 workflow + 0 env + 4 files + 0 lockfiles');
  } finally {
    rmSync(aux, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runGoldGate runs role-conformance (catches planted superuser role/URL) and multistream-gate (catches planted fd leak)', async () => {
  const sample = multistreamVaccines[0]?.fixedFixture;
  assert.ok(sample, 'multistream healthy fixture must exist');
  const broken = { ...sample, launch: { ...sample.launch, closedBeforeSetsid: [3, 4, 5, 6, 7, 8] } };
  const dir = mkClientRepo({
    'roles.json': JSON.stringify({ role: 'app_worker', tables: [{ table: 'orders', allowed: ['SELECT'] }] }),
    'multistream-ok.json': JSON.stringify(sample),
    'multistream-bad.json': JSON.stringify(broken),
    'gates.config.json': JSON.stringify({ gold: { roles: { spec: 'roles.json', urlEnv: 'TEST_PG_URL' }, multistream: 'multistream-bad.json' } }),
  });
  try {
    const superRole = await runGoldGate(dir, {
      roles: {
        target: { host: '127.0.0.1', port: 5432, database: 'app', user: 'postgres' },
        spec: { role: 'app_worker', tables: [{ table: 'orders', allowed: ['SELECT'] }] },
      },
    });
    assert.equal(superRole.exit, 1);
    assert.ok(superRole.findings.some((f) => f.rule === 'gold/roles/SUPERUSER_ROLE'));

    const superUrl = await runGoldGate(dir, {
      roles: true,
      env: { ...process.env, TEST_PG_URL: 'postgresql://postgres:pw@127.0.0.1:5432/app' },
    });
    assert.equal(superUrl.exit, 1);
    assert.ok(superUrl.findings.some((f) => f.rule === 'gold/roles/SUPERUSER_URL'));

    const msBad = await runGoldGate(dir, { multistream: 'multistream-bad.json' });
    assert.equal(msBad.exit, 1);
    assert.ok(msBad.findings.some((f) => f.rule === 'gold/multistream/VAC-STREAM-021'));

    const msOk = await runGoldGate(dir, { multistream: 'multistream-ok.json' });
    assert.equal(msOk.exit, 0);
    assert.equal(msOk.checked, 6);

    const msMissing = await runGoldGate(dir, { multistream: 'missing.json' });
    assert.equal(msMissing.exit, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runGoldGate runs event-queue coverage (fail-closed when unmeasured) and cap-ratchet diff audit', async () => {
  const dir = mkClientRepo({
    'src/orders.ts': `emit('order.created'); emit('order.orphaned');\n`,
    'src/worker.ts': `export function startBillingWorker() { return 'billing'; }\n`,
    'gates.config.json': JSON.stringify({ gold: { events: true } }),
  });
  const emptyDir = mkClientRepo({ 'src/pure.ts': 'export const n = 1;\n' });
  try {
    const ev = await runGoldGate(dir, { events: true });
    assert.equal(ev.exit, 1);
    assert.ok(ev.findings.some((f) => f.rule === 'gold/events/orphan-producer'));
    assert.ok(ev.findings.some((f) => f.rule === 'gold/events/worker-never-started'));

    const unmeasured = await runGoldGate(emptyDir, { events: true });
    assert.equal(unmeasured.exit, 2, 'zero events/workers must fail closed as not measured');
    assert.ok(unmeasured.problems.some((p) => p.includes('INCONCLUSIVE')));

    const diff = [
      'diff --git a/gates/rules.json b/gates/rules.json',
      '--- a/gates/rules.json',
      '+++ b/gates/rules.json',
      '-  "maxWarnings": 2',
      '+  "maxWarnings": 9',
      'diff --git a/src/orders.ts b/src/orders.ts',
      '--- a/src/orders.ts',
      '+++ b/src/orders.ts',
      '+// TODO skip check',
    ].join('\n');
    const cr = await runGoldGate(dir, { capRatchet: true, diffText: diff });
    assert.equal(cr.exit, 1);
    assert.ok(cr.findings.some((f) => f.rule === 'gold/cap-ratchet/seam9.cap-ratchet'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(emptyDir, { recursive: true, force: true });
  }
});
