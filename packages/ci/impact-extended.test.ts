import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  IMPACT_EXTENDED_SCHEMA,
  classifyNonImportFile,
  globToRegExp,
  parseGitNameStatus,
  planExtendedImpact,
  runImpactExtendedCli,
} from './index.ts';

const ALL_TESTS = [
  'packages/billing/tax.test.ts',
  'packages/billing/checkout.test.ts',
  'packages/api/routes-contract.test.ts',
  'packages/db/migrations.test.ts',
  'packages/ui/theme-styles.test.ts',
  'packages/ops/config-loader.test.ts',
  'packages/core/math.test.ts',
];

test('deleted files still trigger reverse dependents, sibling/package tests, and door/route contract tests', () => {
  const plan = planExtendedImpact({
    changes: [{ path: 'packages/billing/tax.ts', status: 'deleted' }],
    allTests: ALL_TESTS,
    previousReverseDeps: {
      'packages/billing/tax.ts': ['packages/billing/checkout.ts'],
      'packages/billing/checkout.ts': ['packages/billing/checkout.test.ts', 'packages/api/routes-contract.test.ts'],
    },
  });
  assert.equal(plan.schema, IMPACT_EXTENDED_SCHEMA);
  assert.equal(plan.fallbackFullSuite, false);
  assert.equal(plan.stats.deletedCount, 1);
  assert.deepEqual(plan.selectedTests, [
    'packages/api/routes-contract.test.ts',
    'packages/billing/checkout.test.ts',
    'packages/billing/tax.test.ts',
  ]);
  assert.ok(plan.reasons.some((r) => r.kind === 'deleted-dependent' && r.test === 'packages/api/routes-contract.test.ts'));
  assert.ok(plan.reasons.some((r) => r.kind === 'deleted-sibling' && r.test === 'packages/billing/tax.test.ts'));
});

test('deleting an API door or route file triggers contract/route tests, and deleting an unmapped orphan fails closed', () => {
  const doorPlan = planExtendedImpact({
    changes: [{ path: 'packages/payments/index.ts', status: 'deleted' }],
    allTests: ALL_TESTS,
  });
  assert.equal(doorPlan.fallbackFullSuite, false);
  assert.deepEqual(doorPlan.selectedTests, ['packages/api/routes-contract.test.ts']);
  assert.equal(doorPlan.reasons[0]?.kind, 'deleted-door');

  const orphanPlan = planExtendedImpact({
    changes: [{ path: 'packages/orphan/lonely.ts', status: 'deleted' }],
    allTests: ALL_TESTS,
  });
  assert.equal(orphanPlan.fallbackFullSuite, true);
  assert.equal(orphanPlan.selectedTests.length, ALL_TESTS.length);
  assert.match(orphanPlan.fallbackReasons[0] ?? '', /orphan\/lonely\.ts.*matched zero tests/);
});

test('non-import SQL, CSS, route/schema registry, and JSON data changes map deterministically to affected suites', () => {
  // SQL migration -> DB/migration tests
  const sqlPlan = planExtendedImpact({
    changes: [{ path: 'db/migrations/0042_add_ledger.sql', status: 'added' }],
    allTests: ALL_TESTS,
  });
  assert.equal(sqlPlan.fallbackFullSuite, false);
  assert.deepEqual(sqlPlan.selectedTests, ['packages/db/migrations.test.ts']);
  assert.equal(sqlPlan.reasons[0]?.kind, 'non-import-sql');

  // CSS asset -> UI/theme tests
  const cssPlan = planExtendedImpact({
    changes: [{ path: 'web/styles/dashboard.css', status: 'modified' }],
    allTests: ALL_TESTS,
  });
  assert.equal(cssPlan.fallbackFullSuite, false);
  assert.deepEqual(cssPlan.selectedTests, ['packages/ui/theme-styles.test.ts']);
  assert.equal(cssPlan.reasons[0]?.kind, 'non-import-css');

  // Route/schema registry JSON -> route/contract tests
  const regPlan = planExtendedImpact({
    changes: [{ path: 'specs/routes.manifest.json', status: 'modified' }],
    allTests: ALL_TESTS,
  });
  assert.equal(regPlan.fallbackFullSuite, false);
  assert.deepEqual(regPlan.selectedTests, ['packages/api/routes-contract.test.ts']);
  assert.equal(regPlan.reasons[0]?.kind, 'non-import-registry');

  // Generic JSON config -> tests referencing it + custom rules
  const dataPlan = planExtendedImpact({
    changes: [{ path: 'config/limits.json', status: 'modified' }],
    allTests: ALL_TESTS,
    testReferences: {
      'packages/ops/config-loader.test.ts': ['config/limits.json'],
    },
    customRules: [
      { id: 'limits-contract', match: 'config/*.json', selectTests: ['packages/api/*.test.ts'] },
    ],
  });
  assert.equal(dataPlan.fallbackFullSuite, false);
  assert.deepEqual(dataPlan.selectedTests, [
    'packages/api/routes-contract.test.ts',
    'packages/ops/config-loader.test.ts',
  ]);
});

test('root manifest changes trigger fail-closed full suite fallback and git name-status parser handles renames & NUL output', () => {
  const manifestPlan = planExtendedImpact({
    changes: [{ path: 'package.json', status: 'modified' }],
    allTests: ALL_TESTS,
  });
  assert.equal(manifestPlan.fallbackFullSuite, true);
  assert.equal(manifestPlan.selectedTests.length, ALL_TESTS.length);

  assert.equal(classifyNonImportFile('db/migrations/001.sql'), 'sql-schema');
  assert.equal(classifyNonImportFile('styles/app.css'), 'style-asset');
  assert.equal(classifyNonImportFile('SCARS.json'), 'route-registry');
  assert.equal(classifyNonImportFile('config/flags.json'), 'data-json');
  assert.equal(classifyNonImportFile('tsconfig.json'), 'root-manifest');
  assert.equal(classifyNonImportFile('packages/core/math.ts'), 'code');
  assert.equal(globToRegExp('db/**/*.sql').test('db/migrations/001.sql'), true);

  const nulDiff = 'D\0packages/billing/tax.ts\0R100\0packages/old/a.ts\0packages/new/b.ts\0M\0styles/main.css\0';
  assert.deepEqual(parseGitNameStatus(nulDiff), [
    { path: 'packages/billing/tax.ts', status: 'deleted' },
    { path: 'packages/new/b.ts', status: 'renamed', previousPath: 'packages/old/a.ts' },
    { path: 'styles/main.css', status: 'modified' },
  ]);

  const lineDiff = 'A\tpackages/core/math.ts\nR095\tpackages/billing/tax.ts\tpackages/billing/vat.ts\n';
  const parsed = parseGitNameStatus(lineDiff);
  assert.deepEqual(parsed, [
    { path: 'packages/core/math.ts', status: 'added' },
    { path: 'packages/billing/vat.ts', status: 'renamed', previousPath: 'packages/billing/tax.ts' },
  ]);
  // Renamed file triggers dependents of its previousPath!
  const renamePlan = planExtendedImpact({
    changes: parsed,
    allTests: ALL_TESTS,
    previousReverseDeps: { 'packages/billing/tax.ts': ['packages/billing/checkout.test.ts'] },
  });
  assert.ok(renamePlan.selectedTests.includes('packages/billing/checkout.test.ts'));
});

test('runImpactExtendedCli emits JSON plan and exits 2 on missing arguments', (t) => {
  const dir = makeTmp(t);
  const file = join(dir, 'impact.json');
  writeFileSync(file, JSON.stringify({ changes: [{ path: 'db/migrations/001.sql', status: 'added' }], allTests: ALL_TESTS }));
  const out: string[] = [], err: string[] = [];
  const code = runImpactExtendedCli(['--input', file, '--json'], { out: (l) => { out.push(l); }, err: (l) => { err.push(l); } });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /packages\/db\/migrations\.test\.ts/);
  assert.equal(runImpactExtendedCli([], { out: () => {}, err: () => {} }), 2);
});
