// N-1 migrations: what the previous release cannot survive is refused, what it never notices passes, and history stays as it landed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkMigrationsKept, checkN1Sql, verifyN1Migrations } from './n1-migrations.ts';

const FILE = 'migrations/0007_x.sql';
const rules = (sql: string): string[] => checkN1Sql(FILE, sql).findings.map((f) => f.rule);

test('DDL that breaks the previous release is refused, by name', () => {
  for (const [sql, rule] of [
    ['DROP TABLE orders', 'drop-table'],
    ['drop table if exists orders, items cascade', 'drop-table'],
    ['ALTER TABLE orders DROP COLUMN note', 'drop-column'],
    ['ALTER TABLE orders DROP note', 'drop-column'],
    ['ALTER TABLE orders ADD COLUMN a int, DROP COLUMN note', 'drop-column'],
    ['ALTER TABLE orders RENAME COLUMN note TO memo', 'rename'],
    ['ALTER TABLE orders RENAME TO purchases', 'rename'],
    ['ALTER INDEX orders_i RENAME TO orders_j', 'rename'],
    ['ALTER TABLE orders ALTER COLUMN total TYPE bigint', 'alter-type'],
    ['ALTER TABLE orders ALTER total SET DATA TYPE numeric(10, 2)', 'alter-type'],
    ["ALTER TYPE status ADD VALUE 'held'", 'alter-type'],
    ['ALTER TABLE orders ALTER COLUMN note SET NOT NULL', 'set-not-null'],
    ['ALTER TABLE orders ADD COLUMN note text NOT NULL', 'not-null-without-default'],
    ['ALTER TABLE orders ADD COLUMN note text NOT NULL DEFAULT NULL', 'not-null-without-default'],
    ['ALTER TABLE orders ADD COLUMN "default" text NOT NULL', 'not-null-without-default'],
    ['ALTER TABLE orders ADD COLUMN p int REFERENCES p (id) ON DELETE SET DEFAULT NOT NULL', 'not-null-without-default'],
  ] as const) assert.deepEqual(rules(`${sql};`), [rule], sql);
});

test('anything not known to be additive is refused', () => {
  for (const sql of [
    'TRUNCATE orders', 'DELETE FROM orders', "UPDATE orders SET note = ''", 'REVOKE SELECT ON orders FROM app', 'SET search_path = other',
    'DO $$ BEGIN DROP TABLE orders; END $$', 'CREATE OR REPLACE VIEW v AS SELECT 1', 'CREATE UNIQUE INDEX i ON orders (note)',
    'ALTER TABLE orders ADD CONSTRAINT c CHECK (total > 0)', 'ALTER TABLE orders ADD UNIQUE (note)', "ALTER TABLE orders ADD COLUMN k text DEFAULT 'x' UNIQUE",
    'INSERT INTO orders SELECT * FROM old_orders', 'INSERT INTO orders (id) VALUES (wipe())',
    'INSERT INTO orders (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2', 'CREATE TABLE copy (id) AS SELECT id FROM orders', 'SELECT wipe()',
  ]) assert.deepEqual([...new Set(rules(sql))], ['not-additive'], sql);
});

test('additive migrations pass', () => {
  const report = checkN1Sql(FILE, `
    BEGIN;
    SET LOCAL lock_timeout = '3s';
    CREATE TABLE refunds (id int PRIMARY KEY, order_id int NOT NULL REFERENCES orders (id));
    ALTER TABLE refunds ADD CONSTRAINT positive CHECK (id > 0), ALTER COLUMN order_id SET NOT NULL;
    CREATE UNIQUE INDEX ON refunds (order_id);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS note text, ADD price numeric(10, 2) NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN "drop column" text DEFAULT 'DROP TABLE orders; it''s text';
    CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_note ON public.orders (note);
    INSERT INTO kinds (id, name, at) VALUES (1, 'a (b)', now()), (2, 'c', now()) ON CONFLICT (id) DO NOTHING;
    COMMENT ON COLUMN orders.note IS 'RENAME me';
    GRANT SELECT ON refunds TO app;
    COMMIT;`);
  assert.deepEqual(report, { ok: true, findings: [], waived: [] });
});

test('only a table this file surely made is new to the previous release', () => {
  assert.deepEqual(rules('CREATE TABLE t (id int); DROP TABLE t;'), []);
  assert.deepEqual(rules('DROP TABLE t; CREATE TABLE t (id int);'), ['drop-table']);
  assert.deepEqual(rules('CREATE TABLE IF NOT EXISTS t (id int); DROP TABLE t;'), ['drop-table']);
  assert.deepEqual(rules('CREATE TABLE "T" (id int); DROP TABLE "t";'), ['drop-table']);
});

test('a marker with a reason lets its own statement through, and it is listed', () => {
  const report = checkN1Sql(FILE, `-- previous-release-safe: nothing has read note since release 41
ALTER TABLE orders DROP COLUMN note;
DROP TABLE carts;`);
  assert.deepEqual(report.waived, [{ file: FILE, line: 2, rule: 'drop-column', reason: 'nothing has read note since release 41' }]);
  assert.deepEqual(report.findings.map((f) => [f.line, f.rule]), [[3, 'drop-table']]);
});

test('a marker that says nothing, stands apart or sits in a string does not count', () => {
  assert.deepEqual(rules('-- previous-release-safe:\nDROP TABLE t;'), ['drop-table']);
  assert.deepEqual(rules('-- previous-release-safe: yes\nDROP TABLE t;'), ['drop-table']);
  assert.deepEqual(rules('-- previous-release-safe: nobody reads this one\n\nDROP TABLE t;'), ['drop-table']);
  assert.deepEqual(rules("DROP TABLE t; -- previous-release-safe: nobody reads this one"), ['drop-table']);
});

test('SQL that cannot be read is refused, marker or not', () => {
  const marker = '-- previous-release-safe: honestly it is quite fine\n';
  assert.deepEqual(rules(`${marker}INSERT INTO t (a) VALUES (E'\\'');`).slice(0, 1), ['unreadable']);
  assert.deepEqual(rules(`${marker}INSERT INTO t (a) VALUES ('open);`), ['unreadable']);
});

test('a landed migration may not change or go, and is not judged again', () => {
  const base = { 'm/0001_a.sql': 'DROP TABLE old;\n', 'm/0002_b.sql': 'CREATE TABLE b (id int);' };
  assert.deepEqual(checkMigrationsKept(base, { ...base, 'm/0001_a.sql': 'DROP TABLE old;\r\n\r\n' }), []);
  assert.equal(verifyN1Migrations(base, { ...base, 'm/0003_c.sql': 'ALTER TABLE b ADD COLUMN c text;' }).ok, true);
  const report = verifyN1Migrations(base, { 'm/0002_b.sql': 'CREATE TABLE b (id bigint);', 'm/0003_c.sql': 'DROP TABLE b;' });
  assert.equal(report.ok, false);
  assert.deepEqual(report.findings.map((f) => [f.file, f.rule]), [
    ['m/0001_a.sql', 'landed-removed'], ['m/0002_b.sql', 'landed-changed'], ['m/0003_c.sql', 'drop-table'],
  ]);
});
