// Planted-fault adversarial test suite for the 5 Lauren Tan T4-REALITY Anti-Fake Gates.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertDistinctShadowBinaries,
  assertNonVacuousMatch,
  buildConformanceLock,
  classifyTestTiers,
  isVacuous,
  nonVacuousMatch,
  scanProdStubs,
  verifyConformanceLock,
} from '../reality-gates.ts';

test('Gate 1 (no-prod-stubs): fails on planted NO_*/closed*/503 stubs and empty entrypoints; passes on real wiring', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-reality-g1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin/stubbed.ts'), 'export const app = wire({ mail: NO_MAIL, relay: closedRelay, live: false });\n');
  writeFileSync(join(dir, 'bin/real.ts'), 'export const app = wire({ mail: createSmtpMail(), relay: createLiveRelay() });\n');

  assert.equal(scanProdStubs(dir, []).some((f) => f.code === 'NO_ENTRYPOINTS'), true);
  const bad = scanProdStubs(dir, ['bin/stubbed.ts']);
  assert.ok(bad.some((f) => f.code === 'PROD_STUB_SYMBOL' && f.message.includes('NO_MAIL')));
  assert.ok(bad.some((f) => f.code === 'PROD_STUB_SYMBOL' && f.message.includes('closedRelay')));
  assert.ok(bad.some((f) => f.code === 'PROD_STUB_SIGNAL'));
  assert.deepEqual(scanProdStubs(dir, ['bin/real.ts']), []);
});

test('Gate 2 (conformance-lock): catches tampered or missing external conformance spec', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-reality-g2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'specs/conformance'), { recursive: true });
  const spec = join(dir, 'specs/conformance/routes.test.ts');
  writeFileSync(spec, 'export const routes = ["/api/v1/orders"];\n');
  const lock = buildConformanceLock(dir, ['specs/conformance/routes.test.ts']);
  assert.deepEqual(verifyConformanceLock(dir, lock), []);

  writeFileSync(spec, 'export const routes = []; // weakened by rewrite agent\n');
  const tampered = verifyConformanceLock(dir, lock);
  assert.ok(tampered.some((f) => f.code === 'CONFORMANCE_TAMPERED'));
});

test('Gate 3 (real-io-ratio): exposes mock-only suites and superuser-only PG tests', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-reality-g3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'test/mock.test.ts'), 'export const ok = 1 + 1 === 2;\n');
  writeFileSync(join(dir, 'test/pg-super.test.ts'), 'const url = "postgres://postgres:pw@127.0.0.1:5432/app";\n');
  writeFileSync(join(dir, 'test/pg-real.test.ts'), 'const sql = "SET ROLE app_user; -- against 127.0.0.1:5432";\n');

  const mockOnly = classifyTestTiers(dir, ['test/mock.test.ts']);
  assert.equal(mockOnly.tierA, 0);
  assert.ok(mockOnly.findings.some((f) => f.code === 'INSUFFICIENT_TIER_A'));

  const superOnly = classifyTestTiers(dir, ['test/pg-super.test.ts']);
  assert.ok(superOnly.findings.some((f) => f.code === 'PG_SUPERUSER_ONLY'));

  const clean = classifyTestTiers(dir, ['test/mock.test.ts', 'test/pg-real.test.ts']);
  assert.equal(clean.tierA, 1);
  assert.equal(clean.tierC, 1);
  assert.deepEqual(clean.findings, []);
});

test('Gate 4 (non-vacuous-parity): rejects double-failure a===b passes and accepts real equal data', () => {
  assert.equal(isVacuous(null), true);
  assert.equal(isVacuous([]), true);
  assert.equal(isVacuous({ status: 503, error: 'NOT_WIRED' }), true);
  assert.equal(isVacuous({ ok: false, data: [] }), true);
  assert.equal(nonVacuousMatch({ status: 503, error: 'offline' }, { status: 503, error: 'offline' }).verdict, 'VACUOUS');
  assert.equal(nonVacuousMatch({ data: [] }, { data: [] }).verdict, 'VACUOUS');
  assert.throws(() => assertNonVacuousMatch(null, null, 'editorOpen'), /VACUOUS/);
  assert.equal(nonVacuousMatch({ status: 200, id: 'ord_1', cents: 1500 }, { status: 200, id: 'ord_1', cents: 1500 }).verdict, 'PASS');
  assert.doesNotThrow(() => assertNonVacuousMatch({ id: 'ord_1' }, { id: 'ord_1' }, 'orderCreate'));
});

test('Gate 5 (cross-binary-shadow): refuses self-comparing PID, binaryPath, or baseUrl', () => {
  const selfCompare = assertDistinctShadowBinaries(
    { label: 'v2', pid: 4242, binaryPath: '/srv/app/server.ts', baseUrl: 'http://127.0.0.1:4000' },
    { label: 'v3', pid: 4242, binaryPath: '/srv/app/server.ts', baseUrl: 'http://127.0.0.1:4000/' },
  );
  assert.equal(selfCompare.length, 3);
  assert.ok(selfCompare.some((f) => f.code === 'SAME_PID'));
  assert.ok(selfCompare.some((f) => f.code === 'SAME_BINARY'));
  assert.ok(selfCompare.some((f) => f.code === 'SAME_BASE_URL'));

  const distinct = assertDistinctShadowBinaries(
    { label: 'v2', pid: 4242, binaryPath: '/srv/v2/server.ts', baseUrl: 'http://127.0.0.1:4001' },
    { label: 'v3', pid: 5353, binaryPath: '/srv/v3/server.ts', baseUrl: 'http://127.0.0.1:4002' },
  );
  assert.deepEqual(distinct, []);
});

test('Gate 1 (no-prod-stubs): catches transitive barrel re-exports of 503/501 stub factories and composite ports with cycle safety', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-reality-g1-trans-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src/ports'), { recursive: true });
  mkdirSync(join(dir, 'bin'), { recursive: true });

  writeFileSync(
    join(dir, 'src/ports/billing.ts'),
    [
      'export function createBillingPort() {',
      "  return { charge: async () => ({ status: 503, error: 'billing gateway offline' }) };",
      '}',
      'export const createRealBilling = () => ({',
      '  // Real gateway implementation (never returns 503 stub)',
      "  charge: async (minor: number) => ({ status: 200, chargedMinor: minor }),",
      '});',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(dir, 'src/ports/payouts.ts'),
    'export const createPayoutsPort = () => new Response("pending rollout", { status: 501 });\n',
  );
  writeFileSync(
    join(dir, 'src/ports/barrel.ts'),
    [
      "export { createBillingPort, createRealBilling } from './billing.ts';",
      "export { createPayoutsPort as createPayouts } from './payouts.ts';",
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(dir, 'src/ports/composite.ts'),
    [
      "import { createBillingPort, createRealBilling } from './barrel.ts';",
      'export const prodPorts = { primary: createRealBilling, billing: createBillingPort };',
      'export const cleanPorts = { primary: createRealBilling };',
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(dir, 'src/ports/cycle-a.ts'),
    "export * from './cycle-b.ts';\nexport * from './payouts.ts';\n",
  );
  writeFileSync(
    join(dir, 'src/ports/cycle-b.ts'),
    "export * from './cycle-a.ts';\nexport * from './composite.ts';\n",
  );

  writeFileSync(
    join(dir, 'bin/stub-barrel.ts'),
    "import { createBillingPort } from '../src/ports/barrel.ts';\nexport const server = createBillingPort();\n",
  );
  writeFileSync(
    join(dir, 'bin/stub-501-cycle.ts'),
    "import { createPayoutsPort } from '../src/ports/cycle-a.ts';\nexport const server = createPayoutsPort();\n",
  );
  writeFileSync(
    join(dir, 'bin/stub-composite.ts'),
    "import { prodPorts } from '../src/ports/cycle-b.ts';\nexport const server = prodPorts;\n",
  );
  writeFileSync(
    join(dir, 'bin/real-barrel.ts'),
    [
      "import { createRealBilling } from '../src/ports/barrel.ts';",
      "import { cleanPorts } from '../src/ports/cycle-b.ts';",
      'export const server = { billing: createRealBilling(), ports: cleanPorts };',
    ].join('\n') + '\n',
  );

  const viaNamedBarrel = scanProdStubs(dir, ['bin/stub-barrel.ts']);
  assert.ok(
    viaNamedBarrel.some((f) => f.code === 'PROD_TRANSITIVE_STUB' && f.message.includes('createBillingPort')),
    `expected transitive 503 stub finding, got: ${JSON.stringify(viaNamedBarrel)}`,
  );

  const viaWildcardCycle = scanProdStubs(dir, ['bin/stub-501-cycle.ts']);
  assert.ok(
    viaWildcardCycle.some((f) => f.code === 'PROD_TRANSITIVE_STUB' && f.message.includes('createPayoutsPort')),
    `expected transitive 501 stub finding through cyclic wildcard barrel, got: ${JSON.stringify(viaWildcardCycle)}`,
  );

  const viaComposite = scanProdStubs(dir, ['bin/stub-composite.ts']);
  assert.ok(
    viaComposite.some((f) => f.code === 'PROD_TRANSITIVE_STUB' && f.message.includes('prodPorts')),
    `expected composite port stub finding, got: ${JSON.stringify(viaComposite)}`,
  );

  assert.deepEqual(
    scanProdStubs(dir, ['bin/real-barrel.ts']),
    [],
    'real non-stub implementation imported from shared barrel must pass cleanly',
  );

  const allowed = scanProdStubs(dir, ['bin/stub-barrel.ts'], [
    { file: 'bin/stub-barrel.ts', symbol: 'createBillingPort', why: 'intentional test allow exception' },
  ]);
  assert.deepEqual(allowed, [], 'explicit documented allow entry should suppress the named transitive stub');
});
