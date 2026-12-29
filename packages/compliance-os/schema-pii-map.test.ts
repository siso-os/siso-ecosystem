// Planted-drift and clean tests for the live schema-vs-PII inventory gate (siso.pii-inventory/1).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from './bin/siso-compliance.ts';
import {
  PII_COLUMN_TOKENS,
  PII_INVENTORY_SCHEMA,
  RESIDENCY_RULEPACKS,
  SUPPORTED_RESIDENCY_REGIMES,
  auditSchemaPiiInventory,
  extractSchemaTables,
  isPiiColumn,
  normalizeIdentifier,
  parsePiiInventory,
} from './index.ts';
import type { Finding, PiiInventoryEntry, PiiInventoryManifest, SourceFile } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();
const src = (path: string, text: string): SourceFile => ({ path, text });

const CLEAN_SQL = src(
  'db/001_init.sql',
  [
    'CREATE TABLE public.staff_payroll (',
    '  id BIGINT PRIMARY KEY,',
    '  full_name TEXT NOT NULL,',
    '  cccd TEXT NOT NULL,',
    '  bank_account TEXT NOT NULL,',
    '  salary BIGINT NOT NULL,',
    '  department TEXT NOT NULL',
    ');',
    'CREATE TABLE customers (',
    '  id BIGINT PRIMARY KEY,',
    '  email TEXT NOT NULL,',
    '  phone TEXT',
    ');',
  ].join('\n'),
);

const CLEAN_ENTRIES: readonly PiiInventoryEntry[] = [
  {
    table: 'staff_payroll',
    column: 'full_name',
    classification: 'personal',
    legalBasis: 'contract',
    retentionDays: 1825,
    residencyRegimes: ['VN-LAW-91-2025'],
    erasureStrategy: 'anonymize',
    storageRegion: 'vn-hcm',
  },
  {
    table: 'staff_payroll',
    column: 'cccd',
    classification: 'government_id',
    legalBasis: 'legal_obligation',
    retentionDays: 1825,
    residencyRegimes: ['VN-LAW-91-2025', 'VN-DECREE-13-2023'],
    erasureStrategy: 'crypto_shred',
    storageRegion: 'vn-hcm',
  },
  {
    table: 'staff_payroll',
    column: 'bank_account',
    classification: 'financial',
    legalBasis: 'contract',
    retentionDays: 1825,
    residencyRegimes: ['VN-LAW-91-2025'],
    erasureStrategy: 'delete',
    storageRegion: 'vn-hcm',
  },
  {
    table: 'staff_payroll',
    column: 'salary',
    classification: 'financial',
    legalBasis: 'legal_obligation',
    retentionDays: 3650,
    residencyRegimes: ['VN-DECREE-13-2023'],
    erasureStrategy: 'anonymize',
    storageRegion: 'vn-hcm',
  },
  {
    table: 'customers',
    column: 'email',
    classification: 'personal',
    legalBasis: 'consent',
    retentionDays: 365,
    residencyRegimes: ['EU-GDPR', 'UK-GDPR'],
    erasureStrategy: 'delete',
    storageRegion: 'eu-west-1',
    transferMechanism: 'adequacy',
  },
  {
    table: 'customers',
    column: 'phone',
    classification: 'personal',
    legalBasis: 'consent',
    retentionDays: 365,
    residencyRegimes: ['EU-GDPR'],
    erasureStrategy: 'delete',
    storageRegion: 'eu-west-1',
  },
];

const cleanManifest = (overrides: Partial<PiiInventoryManifest> = {}): PiiInventoryManifest => ({
  schema: PII_INVENTORY_SCHEMA,
  storageRegion: 'vn-hcm',
  transferMechanism: 'local',
  entries: CLEAN_ENTRIES,
  ...overrides,
});

test('schema-pii: canonical PII token matcher covers all 19 tokens and camelCase variants', () => {
  assert.equal(PII_COLUMN_TOKENS.length, 19);
  assert.equal(SUPPORTED_RESIDENCY_REGIMES.length, 4);
  assert.ok(RESIDENCY_RULEPACKS['VN-LAW-91-2025'].homePrefixes.includes('vn'));
  for (const tok of PII_COLUMN_TOKENS) assert.equal(isPiiColumn(tok), true, tok);
  for (const variant of ['workEmail', 'birthDate', 'nationalId', 'taxId', 'bankAccount', 'ipAddress', 'fullName', 'staff_cccd']) {
    assert.equal(isPiiColumn(variant), true, variant);
  }
  assert.equal(normalizeIdentifier('public."StaffPayroll"'), 'staff_payroll');
  assert.equal(isPiiColumn('department_code'), false);
});

test('schema-pii: clean declared SQL schema passes with zero findings', () => {
  const parsed = parsePiiInventory(cleanManifest());
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(auditSchemaPiiInventory(parsed.value, [CLEAN_SQL]), []);
});

test('schema-pii: fails closed on undeclared staff_payroll.bank_account column', () => {
  const missingBank = cleanManifest({
    entries: CLEAN_ENTRIES.filter((e) => !(e.table === 'staff_payroll' && e.column === 'bank_account')),
  });
  const found = auditSchemaPiiInventory(missingBank, [CLEAN_SQL]);
  assert.deepEqual(rules(found), ['pii-inventory/undeclared-column']);
  assert.match(found[0]?.message ?? '', /staff_payroll\.bank_account/);
});

test('schema-pii: catches undeclared PII column added via ALTER TABLE migration', () => {
  const alterSql = src('db/002_alter.sql', 'ALTER TABLE customers ADD COLUMN IF NOT EXISTS tax_id TEXT;');
  const found = auditSchemaPiiInventory(cleanManifest(), [CLEAN_SQL, alterSql]);
  assert.deepEqual(rules(found), ['pii-inventory/undeclared-column']);
  assert.match(found[0]?.message ?? '', /customers\.tax_id/);
});

test('schema-pii: extracts and enforces PII columns from Drizzle pgTable and sqliteTable', () => {
  const drizzle = src(
    'src/db/schema.ts',
    [
      "import { pgTable, text, serial } from 'drizzle-orm/pg-core';",
      "export const applicants = pgTable('applicants', {",
      "  id: serial('id').primaryKey(),",
      "  mobilePhone: text('mobile').notNull(),",
      "  ipAddr: text('ip_address'),",
      "  status: text('status'),",
      '});',
    ].join('\n'),
  );
  const tables = extractSchemaTables([drizzle]);
  assert.equal(tables.length, 1);
  assert.equal(tables[0]?.format, 'drizzle');
  const found = auditSchemaPiiInventory(cleanManifest({ entries: [] }), [drizzle]);
  assert.deepEqual(rules(found), ['pii-inventory/undeclared-column']);
  assert.equal(found.length, 2);
});

test('schema-pii: extracts and enforces PII columns from Prisma models with @map and @@map', () => {
  const prisma = src(
    'prisma/schema.prisma',
    [
      'model Contractor {',
      '  id Int @id',
      '  taxCode String @map("mst")',
      '  passportNo String @map("passport")',
      '  orders Order[]',
      '  @@map("contractors")',
      '}',
    ].join('\n'),
  );
  const manifest = cleanManifest({
    entries: [
      {
        table: 'contractors',
        column: 'mst',
        classification: 'government_id',
        legalBasis: 'legal_obligation',
        retentionDays: 1825,
        residencyRegimes: ['VN-LAW-91-2025'],
        erasureStrategy: 'delete',
        storageRegion: 'vn-hn',
      },
    ],
  });
  const found = auditSchemaPiiInventory(manifest, [prisma]);
  assert.deepEqual(rules(found), ['pii-inventory/undeclared-column']);
  assert.match(found[0]?.message ?? '', /contractors\.passport/);
});

test('schema-pii: extracts PII columns from TypeScript schema interfaces', () => {
  const tsSchema = src(
    'src/models/member-schema.ts',
    ['export interface MemberTable {', '  id: string;', '  dob: string;', '  ssn: string;', '  plan: string;', '}'].join('\n'),
  );
  const manifest = cleanManifest({
    entries: [
      {
        table: 'member',
        column: 'dob',
        classification: 'sensitive',
        legalBasis: 'contract',
        retentionDays: 730,
        residencyRegimes: ['EU-GDPR'],
        erasureStrategy: 'anonymize',
        storageRegion: 'eu-central-1',
      },
      {
        table: 'member',
        column: 'ssn',
        classification: 'government_id',
        legalBasis: 'legal_obligation',
        retentionDays: 730,
        residencyRegimes: ['EU-GDPR'],
        erasureStrategy: 'crypto_shred',
        storageRegion: 'eu-central-1',
      },
    ],
  });
  assert.deepEqual(auditSchemaPiiInventory(manifest, [tsSchema]), []);
});

test('schema-pii: fails closed on missing or non-positive retentionDays ceiling', () => {
  const zeroRetention = cleanManifest({
    entries: CLEAN_ENTRIES.map((e) => (e.column === 'email' ? { ...e, retentionDays: 0 } : e)),
  });
  assert.deepEqual(rules(auditSchemaPiiInventory(zeroRetention, [CLEAN_SQL])), ['pii-inventory/missing-retention']);

  const parsedMissing = parsePiiInventory({
    ...cleanManifest(),
    entries: CLEAN_ENTRIES.map((e) => {
      if (e.column !== 'phone') return e;
      const { retentionDays: _, ...withoutRetention } = e;
      return withoutRetention;
    }),
  });
  assert.deepEqual(parsedMissing.findings, []);
  assert.deepEqual(rules(auditSchemaPiiInventory(parsedMissing.value, [CLEAN_SQL])), ['pii-inventory/missing-retention']);
});

test('schema-pii: fails closed on missing erasureStrategy', () => {
  const parsed = parsePiiInventory({
    ...cleanManifest(),
    entries: CLEAN_ENTRIES.map((e) => (e.column === 'bank_account' ? { ...e, erasureStrategy: 'none' } : e)),
  });
  assert.deepEqual(parsed.findings, []);
  const found = auditSchemaPiiInventory(parsed.value, [CLEAN_SQL]);
  assert.deepEqual(rules(found), ['pii-inventory/missing-erasure-strategy']);
  assert.match(found[0]?.message ?? '', /bank_account/);
});

test('schema-pii: fails closed on VN-LAW-91-2025 and VN-DECREE-13-2023 off-shore residency breach', () => {
  const offshoreVn = cleanManifest({
    entries: CLEAN_ENTRIES.map((e) =>
      e.column === 'cccd' ? { ...e, storageRegion: 'us-east-1', transferMechanism: 'regulator_approval' } : e,
    ),
  });
  const found = auditSchemaPiiInventory(offshoreVn, [CLEAN_SQL]);
  assert.deepEqual(rules(found), ['pii-inventory/residency-violation']);
  assert.equal(found.length, 2);
  assert.match(found[0]?.message ?? '', /VN-LAW-91-2025/);
  assert.match(found[1]?.message ?? '', /VN-DECREE-13-2023/);
});

test('schema-pii: enforces EU-GDPR and UK-GDPR transfer mechanisms when outside home region', () => {
  const noTransfer = cleanManifest({
    entries: CLEAN_ENTRIES.map((e) =>
      e.column === 'email' ? { ...e, storageRegion: 'us-west-2', transferMechanism: 'none' } : e,
    ),
  });
  const found = auditSchemaPiiInventory(noTransfer, [CLEAN_SQL]);
  assert.deepEqual(rules(found), ['pii-inventory/residency-violation']);
  assert.equal(found.length, 2);

  const withScc = cleanManifest({
    entries: CLEAN_ENTRIES.map((e) =>
      e.column === 'email' ? { ...e, storageRegion: 'us-west-2', transferMechanism: 'scc' } : e,
    ),
  });
  assert.deepEqual(auditSchemaPiiInventory(withScc, [CLEAN_SQL]), []);
});

test('schema-pii: detects stale/phantom inventory entries referencing dropped tables or columns', () => {
  const withPhantom = cleanManifest({
    entries: [
      ...CLEAN_ENTRIES,
      {
        table: 'legacy_users',
        column: 'iban',
        classification: 'financial',
        legalBasis: 'contract',
        retentionDays: 365,
        residencyRegimes: ['EU-GDPR'],
        erasureStrategy: 'delete',
        storageRegion: 'eu-west-1',
      },
      {
        table: 'customers',
        column: 'address',
        classification: 'personal',
        legalBasis: 'contract',
        retentionDays: 365,
        residencyRegimes: ['EU-GDPR'],
        erasureStrategy: 'delete',
        storageRegion: 'eu-west-1',
      },
    ],
  });
  const found = auditSchemaPiiInventory(withPhantom, [CLEAN_SQL]);
  assert.deepEqual(rules(found), ['pii-inventory/stale-entry']);
  assert.equal(found.length, 2);
});

test('schema-pii: rejects duplicate inventory entries, empty schema dirs, and bad configs', () => {
  const first = CLEAN_ENTRIES[0];
  assert.ok(first);
  const dup = cleanManifest({ entries: [...CLEAN_ENTRIES, first] });
  assert.deepEqual(rules(auditSchemaPiiInventory(dup, [CLEAN_SQL])), ['pii-inventory/duplicate-entry']);
  assert.deepEqual(rules(auditSchemaPiiInventory(cleanManifest(), [])), ['pii-inventory/no-schema']);
  assert.deepEqual(rules(parsePiiInventory({ schema: 'wrong/1', entries: [] }).findings), ['pii-inventory/config']);
  assert.deepEqual(rules(parsePiiInventory({ ...cleanManifest(), unknownKey: true }).findings), ['pii-inventory/config']);
});

test('schema-pii CLI: exits 0 on clean schema, 1 on drift with JSON report, and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-schema-pii-'));
  try {
    const run = (...argv: string[]): readonly [number, string] => {
      const out: string[] = [];
      return [
        main(argv, (t) => {
          out.push(t);
        }),
        out.join(''),
      ];
    };
    const dbDir = join(dir, 'db');
    mkdirSync(dbDir, { recursive: true });
    writeFileSync(join(dbDir, '001_init.sql'), CLEAN_SQL.text);

    const cleanCfg = join(dir, 'clean.json');
    writeFileSync(cleanCfg, JSON.stringify(cleanManifest()));
    assert.deepEqual(run('schema-pii', '--config', cleanCfg, '--dir', dbDir), [0, 'schema-pii: clean\n']);

    const driftCfg = join(dir, 'drift.json');
    writeFileSync(
      driftCfg,
      JSON.stringify(
        cleanManifest({
          entries: CLEAN_ENTRIES.filter((e) => e.column !== 'bank_account'),
        }),
      ),
    );
    const [driftCode, driftOut] = run('schema-pii', '--config', driftCfg, '--dir', dbDir, '--json');
    assert.equal(driftCode, 1);
    assert.match(driftOut, /"ok": false[\s\S]*pii-inventory\/undeclared-column[\s\S]*bank_account/);

    assert.equal(run('schema-pii', '--config', cleanCfg)[0], 2);
    assert.equal(run('schema-pii', '--config', join(dir, 'missing.json'), '--dir', dbDir)[0], 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
