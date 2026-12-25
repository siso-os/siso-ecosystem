// Per-owner migrations on a real SQLite: equal numbers side by side, edits refused, failures leaving nothing. Postgres: what is sent, in order.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { must } from '../../test-support/support.ts';
import {
  applyPgMigrations, applySqliteMigrations, assertAdditiveMigration, BlockMigrationError, migrationSha256, pendingSteps, planBlockMigrations,
  suggestNextVersion,
} from './block-migrations.ts';
import type { BlockMigration, MigrationErrorCode, PgMigrationClient } from './block-migrations.ts';

const code = (want: MigrationErrorCode) => (e: unknown): boolean => e instanceof BlockMigrationError && e.code === want;
const now = (): Date => new Date('2030-01-02T03:04:05.000Z');
const block = (name: string): BlockMigration[] => [
  { version: '0001', sql: `CREATE TABLE ${name}_items (id INTEGER PRIMARY KEY, label TEXT)` },
  { version: '0004', sql: `ALTER TABLE ${name}_items ADD COLUMN note TEXT; INSERT INTO ${name}_items (id, note) VALUES (1, 'a;b');` },
];
const LEDGER = 'SELECT owner, version FROM _block_migrations ORDER BY owner, version';
const BOTH = ['billing/0001', 'billing/0004', 'calendar/0001', 'calendar/0004'];
const ledger = (rows: readonly Readonly<Record<string, unknown>>[]): string[] => rows.map((r) => `${String(r['owner'])}/${String(r['version'])}`);
const tables = (db: DatabaseSync): unknown[] => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r['name']);

test('sqlite: two owners both run 0001 and 0004, and a second run applies nothing', () => {
  const db = new DatabaseSync(':memory:');
  for (const owner of ['billing', 'calendar']) {
    assert.deepEqual(applySqliteMigrations(db, owner, block(owner), { now }), { owner, applied: ['0001', '0004'], skipped: [], unlisted: [] });
  }
  assert.deepEqual(ledger(db.prepare(LEDGER).all()), BOTH);
  assert.equal(db.prepare('SELECT note FROM calendar_items').get()?.['note'], 'a;b');
  assert.deepEqual(applySqliteMigrations(db, 'billing', block('billing')), { owner: 'billing', applied: [], skipped: ['0001', '0004'], unlisted: [] });
  assert.equal(db.prepare('SELECT applied_at FROM _block_migrations').get()?.['applied_at'], '2030-01-02T03:04:05.000Z');
});

test('sqlite: an applied migration that was edited is refused, and nothing pending beside it runs', () => {
  const db = new DatabaseSync(':memory:');
  const [first, second] = block('billing');
  applySqliteMigrations(db, 'billing', [must(first, 'first')]);
  const edited = { version: '0001', sql: 'CREATE TABLE billing_items (id INTEGER PRIMARY KEY)' };
  assert.throws(() => applySqliteMigrations(db, 'billing', [edited, must(second, 'second')]), code('MIGRATION_CHECKSUM_MISMATCH'));
  assert.deepEqual(ledger(db.prepare(LEDGER).all()), ['billing/0001']);
  assert.equal(db.isTransaction, false);
});

test('sqlite: a failing migration takes the whole run back, and the caller\'s own open transaction is left alone', () => {
  const db = new DatabaseSync(':memory:');
  assert.throws(() => applySqliteMigrations(db, 'billing', [...block('billing'), { version: '0005', sql: 'INSERT INTO missing VALUES (1)' }]), /missing/);
  assert.deepEqual(tables(db), []);
  db.exec('BEGIN; CREATE TABLE mine (id INTEGER)');
  assert.throws(() => applySqliteMigrations(db, 'billing', block('billing')), /transaction/);
  db.exec('COMMIT');
  assert.deepEqual(tables(db), ['mine']);
});

test('steps run in order whatever order they are given, and one that is no longer shipped is reported', () => {
  const db = new DatabaseSync(':memory:');
  assert.deepEqual(applySqliteMigrations(db, 'billing', block('billing').toReversed()).applied, ['0001', '0004']);
  assert.deepEqual(applySqliteMigrations(db, 'billing', block('billing').slice(0, 1)).unlisted, ['0004']);
});

test('one step is one version: twice in a list, or renamed after it was applied, is refused with a free number', () => {
  const plan = planBlockMigrations('sqlite', 'billing', [{ version: '0004_b', sql: 'SELECT 1' }]);
  assert.throws(() => pendingSteps(plan, [{ version: '0004_a', sha256: migrationSha256('SELECT 1') }]), /MIGRATION_STEP_TAKEN.*use 0005_b/);
  const twice = ['0004_a', '0004_b'].map((version) => ({ version, sql: 'SELECT 1' }));
  assert.throws(() => planBlockMigrations('sqlite', 'billing', twice), code('MIGRATION_STEP_TAKEN'));
});

test('suggestNextVersion keeps a free step and moves past taken ones', () => {
  assert.equal(suggestNextVersion(['0001', '0004'], '0004'), '0005');
  assert.equal(suggestNextVersion(['0004_client_step', '0005'], '0004_add_index'), '0006_add_index');
  assert.equal(suggestNextVersion(['0001'], '0004'), '0004');
  assert.throws(() => suggestNextVersion(['9999'], '9999'), code('MIGRATION_NO_FREE_STEP'));
  assert.throws(() => suggestNextVersion(['4'], '0004'), code('MIGRATION_BAD_VERSION'));
});

test('names that do not fit the pattern are refused', () => {
  for (const owner of ['', 'Billing', '1st', 'a b', "a'; --", 'a\n', 'a'.repeat(64)]) {
    assert.throws(() => planBlockMigrations('postgres', owner, []), code('MIGRATION_BAD_OWNER'), JSON.stringify(owner));
  }
  for (const version of ['1', '00001', '0001-a', '0001_', '0001_A', '0001\n']) {
    assert.throws(() => planBlockMigrations('postgres', 'billing', [{ version, sql: 'SELECT 1' }]), code('MIGRATION_BAD_VERSION'), JSON.stringify(version));
  }
  assert.throws(() => planBlockMigrations('postgres', 'billing', [], { searchPath: ['a"; --'] }), code('MIGRATION_BAD_SCHEMA'));
  assert.throws(() => planBlockMigrations('sqlite', 'billing', [], { searchPath: ['app'] }), code('MIGRATION_BAD_SCHEMA'));
});

test('destructive SQL is refused unless it is allowed', () => {
  const destructive = [
    'DROP TABLE a', 'drop\n table if exists a', 'DROP/* x */TABLE a', 'ALTER TABLE a DROP COLUMN b', 'ALTER TABLE a DROP b',
    'ALTER TABLE "a" DROP "b"', 'ALTER TABLE a ADD c int, DROP b', 'TRUNCATE a', 'SELECT 1; TRUNCATE TABLE a', 'DROP SCHEMA app CASCADE',
    'DO $$ BEGIN DROP TABLE a; END $$', "DO $x$ BEGIN EXECUTE 'DROP TABLE a'; END $x$", "SELECT 'it''s'; DROP TABLE a", "SELECT E'\\''; DROP TABLE a; --'",
  ];
  for (const sql of destructive) {
    assert.throws(() => assertAdditiveMigration(sql), code('MIGRATION_DESTRUCTIVE'), sql);
    assert.doesNotThrow(() => assertAdditiveMigration(sql, { allowDestructive: true }), sql);
  }
  const additive = [
    'CREATE TABLE a (dropped int)', '-- DROP TABLE a\nSELECT 1', "INSERT INTO a VALUES ('DROP TABLE a')", 'ALTER TABLE a DROP CONSTRAINT c',
    'ALTER TABLE a ALTER COLUMN b DROP NOT NULL', 'REVOKE DELETE, TRUNCATE ON a FROM app', 'DROP INDEX a_idx',
  ];
  for (const sql of additive) assert.doesNotThrow(() => assertAdditiveMigration(sql), sql);
  for (const sql of ["SELECT 'open", 'SELECT 1 /* open', '/* /* */ SELECT 1 */', 'DO $$ open']) {
    assert.throws(() => assertAdditiveMigration(sql), code('MIGRATION_BAD_SQL'), sql);
  }
});

test('the runner asks for allowDestructive on the migration itself', () => {
  const db = new DatabaseSync(':memory:');
  applySqliteMigrations(db, 'billing', block('billing'));
  const drop = { version: '0005', sql: 'DROP TABLE billing_items' };
  assert.throws(() => applySqliteMigrations(db, 'billing', [...block('billing'), drop]), code('MIGRATION_DESTRUCTIVE'));
  assert.deepEqual(applySqliteMigrations(db, 'billing', [...block('billing'), { ...drop, allowDestructive: true }]).applied, ['0005']);
});

test('a migration may not end the transaction or be empty, but a trigger body may say BEGIN and END', () => {
  const plan = (sql: string) => planBlockMigrations('sqlite', 'billing', [{ version: '0001', sql }]);
  for (const sql of ['SELECT 1; COMMIT', 'BEGIN; SELECT 1', 'END', 'rollback', '/* x */ COMMIT;']) {
    assert.throws(() => plan(sql), code('MIGRATION_TRANSACTION_CONTROL'), sql);
  }
  for (const sql of ['', ' ; ', '-- nothing']) assert.throws(() => plan(sql), code('MIGRATION_BAD_SQL'), sql);
  const db = new DatabaseSync(':memory:');
  const trigger = 'CREATE TABLE t (n); CREATE TRIGGER g AFTER INSERT ON t BEGIN DELETE FROM t WHERE n = 0; END;';
  assert.deepEqual(applySqliteMigrations(db, 'billing', [{ version: '0001', sql: trigger }]).applied, ['0001']);
});

test('the checksum ignores line endings and outer space, and sees a change inside a string', () => {
  assert.equal(migrationSha256('\uFEFFSELECT 1;\r\nSELECT 2;\r\n'), migrationSha256('SELECT 1;\nSELECT 2;'));
  assert.notEqual(migrationSha256("SELECT 'a b'"), migrationSha256("SELECT 'a  b'"));
});

test('the Postgres plan locks first and passes values as $n; the SQLite plan uses ?', () => {
  const pg = planBlockMigrations('postgres', 'billing', block('billing'), { searchPath: ['app', 'public'] });
  assert.match(pg.begin, /^BEGIN/);
  assert.deepEqual(pg.prelude[0], { text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: ['"app"._block_migrations'] });
  assert.equal(pg.prelude[1]?.text, 'SET LOCAL search_path TO "app", "public"');
  assert.match(pg.readApplied.text, /owner = \$1 /);
  assert.deepEqual(pg.readApplied.params, ['billing']);
  assert.match(pg.recordSql, /VALUES \(\$1, \$2, \$3, \$4\)$/);
  const lite = planBlockMigrations('sqlite', 'billing', block('billing'));
  assert.equal(lite.begin, 'BEGIN IMMEDIATE');
  assert.match(lite.recordSql, /VALUES \(\?, \?, \?, \?\)$/);
  assert.doesNotMatch(JSON.stringify(lite), /\$1|advisory/);
});

/** Answers the ledger read with `rows`, fails on `bad`, and keeps what it was sent. */
const recorder = (rows: readonly Readonly<Record<string, unknown>>[], bad?: string) => {
  const sent: [text: string, params?: string[]][] = [];
  const client: PgMigrationClient = {
    query: async (text, params) => {
      sent.push(params ? [text, params] : [text]);
      if (text === bad) throw new Error('refused by the server');
      return { rows: text.startsWith('SELECT version') ? rows : [] };
    },
  };
  return { client, sent };
};

test('the Postgres run: lock, path, ledger, then each pending step with its row, then COMMIT', async () => {
  const [first, second] = block('billing').map((m) => ({ ...m, sha256: migrationSha256(m.sql) }));
  const { client, sent } = recorder([{ version: '0001', sha256: must(first, 'first').sha256 }]);
  const plan = planBlockMigrations('postgres', 'billing', block('billing'), { searchPath: ['app'] });
  const result = await applyPgMigrations(client, 'billing', block('billing'), { searchPath: ['app'], now });
  assert.deepEqual(result, { owner: 'billing', applied: ['0004'], skipped: ['0001'], unlisted: [] });
  const [lock, path, table] = plan.prelude.map((q) => q.text);
  assert.deepEqual(sent, [
    [plan.begin], [lock, ['"app"._block_migrations']], [path], [table], [plan.readApplied.text, ['billing']],
    [path], [must(second, 'second').sql], [plan.recordSql, ['billing', '0004', must(second, 'second').sha256, '2030-01-02T03:04:05.000Z']], ['COMMIT'],
  ]);
});

test('the Postgres run rolls back on an edited migration and on a server error, and never commits', async () => {
  const tampered = recorder([{ version: '0001', sha256: 'other' }]);
  await assert.rejects(applyPgMigrations(tampered.client, 'billing', block('billing')), code('MIGRATION_CHECKSUM_MISMATCH'));
  const failing = recorder([], must(block('billing')[1], 'second').sql);
  await assert.rejects(applyPgMigrations(failing.client, 'billing', block('billing')), /refused by the server/);
  for (const { sent } of [tampered, failing]) {
    assert.deepEqual(sent.at(-1), ['ROLLBACK']);
    assert.equal(sent.some(([text]) => text === 'COMMIT'), false);
  }
});
