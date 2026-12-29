import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  DATA_QUALITY_SCHEMA,
  evaluateDataQualityContract,
  isValidIsoDateString,
  parseDataQualityContract,
  parseDataQualityDataset,
  runDataResilienceCli,
  type DataQualityContract,
  type DataQualityDataset,
} from './index.ts';

function makeInvoiceContract(): DataQualityContract {
  return {
    table: 'invoices',
    freshness: { timestampColumn: 'created_at', maxStaleSeconds: 300 },
    volume: { minRows: 2, maxRows: 500, baselineRows: 3, maxGrowthMultiplier: 10 },
    nullRateCeilings: [
      { column: 'account_id', maxNullRate: 0 },
      { column: 'notes', maxNullRate: 0.5 },
    ],
    primaryKey: ['invoice_id'],
    uniqueKeys: [['external_ref']],
    foreignKeys: [{ column: 'account_id', parentTable: 'accounts', parentColumn: 'id' }],
    columnRules: [
      { column: 'minor_units', kind: 'non-negative-minor-units' },
      { column: 'billing_date', kind: 'iso-date' },
      { column: 'status', kind: 'enum', allowedValues: ['draft', 'issued', 'paid'] },
      { column: 'tax_bps', kind: 'range', min: 0, max: 3000, integerOnly: true },
    ],
  };
}

function makeCleanDataset(): DataQualityDataset {
  return {
    mode: 'rows',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    rows: [
      {
        invoice_id: 'inv-1',
        external_ref: 'ref-101',
        account_id: 'acct-1',
        minor_units: 12_500,
        billing_date: '2026-06-15',
        status: 'issued',
        tax_bps: 2000,
        notes: 'ok',
        created_at: '2026-06-15T11:58:00.000Z',
      },
      {
        invoice_id: 'inv-2',
        external_ref: 'ref-102',
        account_id: 'acct-2',
        minor_units: 0,
        billing_date: '2026-06-15',
        status: 'paid',
        tax_bps: 0,
        notes: null,
        created_at: '2026-06-15T11:59:30.000Z',
      },
    ],
    parentTables: {
      accounts: [{ id: 'acct-1' }, { id: 'acct-2' }],
    },
  };
}

test('clean row batch passes all 6 data-quality contract dimensions', () => {
  const report = evaluateDataQualityContract(makeInvoiceContract(), makeCleanDataset());
  assert.equal(report.schema, DATA_QUALITY_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.rowsEvaluated, 2);
  assert.equal(report.latestEventAgeSeconds, 30);
  assert.deepEqual(report.violations, []);
  assert.deepEqual(report.checks, {
    freshness: true,
    volume: true,
    nullRates: true,
    uniqueness: true,
    referentialIntegrity: true,
    domainInvariants: true,
  });
});

test('planted silent 0-row truncation fails closed with SILENT_EMPTY_TRUNCATION', () => {
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    mode: 'rows',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    rows: [],
    parentTables: { accounts: [{ id: 'acct-1' }] },
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.volume, false);
  assert.equal(report.counts.SILENT_EMPTY_TRUNCATION, 1);
  assert.equal(report.checks.freshness, false);
});

test('planted 10x synthetic duplication spike fails closed with VOLUME_SPIKE_DETECTED', () => {
  const baseRows = Array.from({ length: 30 }, (_, i) => ({
    invoice_id: `inv-${i}`,
    external_ref: `ref-${i}`,
    account_id: 'acct-1',
    minor_units: 1000,
    billing_date: '2026-06-15',
    status: 'issued',
    tax_bps: 500,
    notes: 'dup',
    created_at: '2026-06-15T11:59:00.000Z',
  }));
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    mode: 'rows',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    rows: baseRows,
    parentTables: { accounts: [{ id: 'acct-1' }] },
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.volume, false);
  assert.equal(report.counts.VOLUME_SPIKE_DETECTED, 1);
});

test('planted freshness SLA breach fails closed with FRESHNESS_SLA_BREACHED', () => {
  const dataset = makeCleanDataset();
  assert.equal(dataset.mode, 'rows');
  const staleRows = dataset.rows.map((r) => ({ ...r, created_at: '2026-06-15T11:40:00.000Z' }));
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    ...dataset,
    rows: staleRows,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.freshness, false);
  assert.equal(report.latestEventAgeSeconds, 1200);
  assert.equal(report.counts.FRESHNESS_SLA_BREACHED, 1);
});

test('planted null-spike on required column fails closed with NULL_RATE_EXCEEDED', () => {
  const dataset = makeCleanDataset();
  assert.equal(dataset.mode, 'rows');
  const [r0, r1] = dataset.rows;
  assert.ok(r0 && r1);
  const rows = [r0, { ...r1, account_id: null }];
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    ...dataset,
    rows,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.nullRates, false);
  assert.ok(report.violations.some((v) => v.code === 'NULL_RATE_EXCEEDED' && v.column === 'account_id'));
});

test('planted orphan foreign key fails closed with ORPHAN_FOREIGN_KEY', () => {
  const dataset = makeCleanDataset();
  assert.equal(dataset.mode, 'rows');
  const [r0, r1] = dataset.rows;
  assert.ok(r0 && r1);
  const rows = [r0, { ...r1, account_id: 'acct-deleted-999' }];
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    ...dataset,
    rows,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.referentialIntegrity, false);
  const fkViolation = report.violations.find((v) => v.code === 'ORPHAN_FOREIGN_KEY');
  assert.ok(fkViolation);
  assert.equal(fkViolation.column, 'account_id');
  assert.equal(fkViolation.count, 1);
  assert.deepEqual(fkViolation.sampleRowIndices, [1]);
});

test('missing parent table when foreign key is declared fails closed with MISSING_PARENT_TABLE', () => {
  const dataset = makeCleanDataset();
  assert.equal(dataset.mode, 'rows');
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    mode: 'rows',
    evaluatedAt: dataset.evaluatedAt,
    rows: dataset.rows,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.referentialIntegrity, false);
  assert.equal(report.counts.MISSING_PARENT_TABLE, 1);
});

test('planted primary key null, duplicate primary key, and duplicate unique key fail closed', () => {
  const dataset = makeCleanDataset();
  assert.equal(dataset.mode, 'rows');
  const first = dataset.rows[0] ?? {};
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    ...dataset,
    rows: [
      first,
      { ...first },
      { ...first, invoice_id: null, external_ref: 'ref-unique-3' },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.uniqueness, false);
  assert.equal(report.counts.PRIMARY_KEY_DUPLICATE, 1);
  assert.equal(report.counts.PRIMARY_KEY_NULL, 1);
  assert.equal(report.counts.UNIQUE_KEY_DUPLICATE, 1);
});

test('planted domain invariants: negative/float minor-unit money, invalid calendar date, bad enum, NaN/Infinity', () => {
  const dataset = makeCleanDataset();
  assert.equal(dataset.mode, 'rows');
  const first = dataset.rows[0] ?? {};
  const second = dataset.rows[1] ?? {};
  const report = evaluateDataQualityContract(makeInvoiceContract(), {
    ...dataset,
    rows: [
      { ...first, minor_units: -50, billing_date: '2026-02-30', status: 'ghost', tax_bps: 9999 },
      { ...second, minor_units: 19.99, extra_metric: Number.NaN },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.domainInvariants, false);
  assert.equal(report.counts.NON_FINITE_NUMBER, 1);
  assert.ok(report.violations.some((v) => v.code === 'DOMAIN_INVARIANT_VIOLATION' && v.column === 'minor_units'));
  assert.ok(report.violations.some((v) => v.code === 'DOMAIN_INVARIANT_VIOLATION' && v.column === 'billing_date'));
  assert.ok(report.violations.some((v) => v.code === 'DOMAIN_INVARIANT_VIOLATION' && v.column === 'status'));
  assert.ok(report.violations.some((v) => v.code === 'DOMAIN_INVARIANT_VIOLATION' && v.column === 'tax_bps'));
  assert.equal(isValidIsoDateString('2026-02-28'), true);
  assert.equal(isValidIsoDateString('2026-02-30'), false);
});

test('table summary profile mode passes clean profile and catches planted violations', () => {
  const contract = makeInvoiceContract();
  const clean = evaluateDataQualityContract(contract, {
    mode: 'profile',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    profile: {
      rowCount: 12,
      latestEventAgeSeconds: 45,
      columnNullCounts: { account_id: 0, notes: 3 },
      primaryKeyNullCount: 0,
      primaryKeyDuplicateCount: 0,
      orphanForeignKeyCounts: { account_id: 0 },
      nonFiniteValueCount: 0,
    },
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.mode, 'profile');

  const broken = evaluateDataQualityContract(contract, {
    mode: 'profile',
    evaluatedAt: '2026-06-15T12:00:00.000Z',
    profile: {
      rowCount: 12,
      latestEventAgeSeconds: 900,
      columnNullCounts: { account_id: 2, notes: 1 },
      primaryKeyDuplicateCount: 4,
      orphanForeignKeyCounts: { account_id: 3 },
      nonFiniteValueCount: 1,
      domainViolationCounts: { minor_units: 2 },
    },
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.checks.freshness, false);
  assert.equal(broken.checks.nullRates, false);
  assert.equal(broken.checks.uniqueness, false);
  assert.equal(broken.checks.referentialIntegrity, false);
  assert.equal(broken.checks.domainInvariants, false);
});

test('parsers validate contract and dataset schemas strictly', () => {
  assert.equal(parseDataQualityContract(makeInvoiceContract()).ok, true);
  assert.equal(parseDataQualityContract({ table: 123 }).ok, false);
  assert.equal(parseDataQualityDataset(makeCleanDataset()).ok, true);
  assert.equal(parseDataQualityDataset({ mode: 'stream', evaluatedAt: '2026-06-15T00:00:00Z' }).ok, false);
});

test('runDataResilienceCli quality subcommand supports bundle or --contract split and exit codes 0/1/2', (t) => {
  const dir = makeTmp(t);
  const contractFile = join(dir, 'contract.json');
  const cleanFile = join(dir, 'clean.json');
  const brokenBundle = join(dir, 'broken-bundle.json');
  const invalidFile = join(dir, 'invalid.json');

  writeFileSync(contractFile, JSON.stringify(makeInvoiceContract()));
  writeFileSync(cleanFile, JSON.stringify(makeCleanDataset()));
  writeFileSync(
    brokenBundle,
    JSON.stringify({
      contract: makeInvoiceContract(),
      dataset: { mode: 'rows', evaluatedAt: '2026-06-15T12:00:00.000Z', rows: [] },
    }),
  );
  writeFileSync(invalidFile, JSON.stringify({ nope: true }));

  const run = (argv: readonly string[]) => {
    const out: string[] = [];
    const errLines: string[] = [];
    const code = runDataResilienceCli(argv, {
      out: (line) => { out.push(line); },
      err: (line) => { errLines.push(line); },
    });
    return { code, out: out.join('\n'), err: errLines.join('\n') };
  };

  const pass = run(['quality', '--input', cleanFile, '--contract', contractFile, '--json']);
  assert.equal(pass.code, 0);
  assert.match(pass.out, /"siso\.data-quality\/1"/);

  const fail = run(['quality', '--input', brokenBundle]);
  assert.equal(fail.code, 1);
  assert.match(fail.out, /SILENT_EMPTY_TRUNCATION/);

  assert.equal(run(['quality', '--input', invalidFile]).code, 2);
  assert.equal(run(['quality']).code, 2);
});
