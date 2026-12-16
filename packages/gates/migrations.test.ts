import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { parseConfig } from './config.ts';
import { runGates } from './engine.ts';
import { buildFrozenLedger, lintMigration, statements } from './gates/migrations-forward.ts';
import type { LintOptions } from './gates/migrations-forward.ts';

const O: LintOptions = { priorFunctions: new Set(), allowMarker: 'sql-lint:', contractMarker: 'contract:', reasonMin: 12, runnerSetsTimeouts: true };
const rules = (sql: string, o: Partial<LintOptions> = {}): string[] => lintMigration(sql, { ...O, ...o }).map((h) => h.rule).toSorted();

test('statements: semicolons inside strings, comments and $$ bodies do not split', () => {
  const s = statements("-- a; b\ninsert into t values ('x;y');\ncreate function f() returns int as $$ select 1; $$ language sql;\n");
  assert.equal(s.length, 2);
  assert.equal(s[1]?.line, 3);
  assert.deepEqual(s[0]?.notes, ['-- a; b']);
});

test('previous-release rules: each fires on an existing table and not on one this file creates', () => {
  assert.deepEqual(rules('alter table orders alter column note set not null;'), ['set-not-null']);
  assert.deepEqual(rules('create table orders (note text);\nalter table orders alter column note set not null;'), []);
  assert.deepEqual(rules('drop table orders;'), ['drop-table']);
  assert.deepEqual(rules('alter table orders drop column note;'), ['drop-column']);
  assert.deepEqual(rules('alter table orders alter column n type bigint;'), ['alter-column-type']);
  assert.deepEqual(rules('alter table orders rename column a to b;'), ['rename']);
  assert.deepEqual(rules('alter table orders add column a int not null;'), ['add-not-null-no-default']);
  assert.deepEqual(rules('alter table orders add column a int not null default 0;'), []);
  assert.deepEqual(rules('create index i on orders (a);'), ['index-not-concurrent']);
  assert.deepEqual(rules('create index concurrently i on orders (a);'), []);
  assert.deepEqual(rules('alter table orders add constraint fk foreign key (u) references users (id);'), ['constraint-not-valid']);
  assert.deepEqual(rules('alter table orders add constraint fk foreign key (u) references users (id) not valid;'), []);
  assert.deepEqual(rules('create or replace function f() returns int as $$ select 1 $$ language sql;', { priorFunctions: new Set(['f']) }), ['n-minus-1']);
  assert.deepEqual(rules('create or replace function g() returns int as $$ select 1 $$ language sql;'), []);
  assert.deepEqual(rules("insert into notes values ('alter table orders drop column x');"), [], 'a string is data');
});

test('lock and statement timeouts are required where the runner does not set them', () => {
  const sql = 'alter table orders add column a int;';
  assert.deepEqual(rules(sql, { runnerSetsTimeouts: false }), ['missing-lock-timeout', 'missing-statement-timeout']);
  assert.deepEqual(rules(`set lock_timeout = '3s';\nset statement_timeout = '60s';\n${sql}`, { runnerSetsTimeouts: false }), []);
  assert.deepEqual(rules('create table t (a int);', { runnerSetsTimeouts: false }), [], 'a new table locks nothing N-1 uses');
});

test('accepted by a reasoned note above the statement, or by the contract first line for drops', () => {
  assert.deepEqual(rules('-- sql-lint: allow set-not-null every writer sets note since release 41\nalter table orders alter column note set not null;'), []);
  assert.deepEqual(rules('-- sql-lint: allow set-not-null short\nalter table orders alter column note set not null;'), ['set-not-null'], 'a reason needs 12+ characters');
  assert.deepEqual(rules('-- contract: nothing reads orders.note since 0040\nalter table orders drop column note;'), []);
  assert.deepEqual(rules('-- contract: nothing reads orders.note since 0040\nalter table orders alter column note set not null;'), ['set-not-null'], 'the contract mark covers drops and renames only');
});

const temps: string[] = [];
after(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });
const repo = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), 'siso-gates-mig-'));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
};

test('folders: configured numbering, pinned duplicates, gaps, stale pins and discovery', async () => {
  const root = repo({
    'box/migrations/0001_a.sql': 'create table a (id int);',
    'box/migrations/0002_b.sql': 'create table b (id int);',
    'box/migrations/0002_c.sql': 'create table c (id int);',
    'box/migrations/0003_d.sql': 'create table d (id int);',
    'box/migrations/0003_e.sql': 'create table e (id int);',
    'box/migrations/0005_f.sql': 'create table f (id int);',
    'api/migrations/0001_a.sql': 'create table a (id int);',
    'api/migrations/0003_c.sql': 'create table c (id int);',
    'api/migrations/bad name.sql': 'select 1;',
    'ts/migrations/20260101120000_a.sql': 'create table a (id int);',
  });
  const cfg = parseConfig({ migrations: { dirs: [{ dir: 'box/migrations', pinnedDuplicates: ['0002', '0004'], allowGaps: true, runnerSetsTimeouts: true }] } });
  const r = await runGates(root, cfg, { only: ['migrations-forward'], today: '2026-12-09', workers: 0 });
  const got = r.findings.map((f) => `${f.rule} ${f.file}`).toSorted();
  assert.deepEqual(got, [
    'migrations/bad-name api/migrations/bad name.sql',
    'migrations/duplicate-number box/migrations/0003_e.sql',
    'migrations/gap api/migrations/0003_c.sql',
    'migrations/stale-pin box/migrations',
  ]);
  assert.equal(r.metrics['migrations-forward']?.['dirs'], 3);
  assert.equal(r.metrics['migrations-forward']?.['migrations'], 10);
  assert.equal(r.metrics['migrations-forward']?.['pinnedDuplicatesSeen'], 1);
});

// Folded from packages/db/sql-safety (v1.1.0): that second linter is gone; its planted shapes and safe shapes are held here.
const T = "SET lock_timeout = '3s'; SET statement_timeout = '60s';\n";
const PLANTED: Readonly<Record<string, string>> = {
  'set-not-null': 'ALTER TABLE creators ALTER COLUMN handle SET NOT NULL;',
  'index-not-concurrent': 'CREATE INDEX idx_creators_handle ON creators (handle);',
  'drop-table': 'DROP TABLE legacy_tips;',
  'drop-column': 'ALTER TABLE creators DROP COLUMN legacy_flag;',
  'alter-column-type': 'ALTER TABLE payouts ALTER COLUMN amount TYPE bigint;',
  rename: 'ALTER TABLE creators RENAME COLUMN name TO display_name;',
  'add-not-null-no-default': 'ALTER TABLE creators ADD COLUMN tier text NOT NULL;',
};

test('sql-safety fold: each planted unsafe shape is red on its own rule', () => {
  for (const [rule, sql] of Object.entries(PLANTED)) assert.ok(rules(T + sql).includes(rule), `${rule}: ${rules(T + sql).join(',')}`);
  assert.ok(rules("SET statement_timeout = '60s';\nALTER TABLE creators ADD COLUMN bio text NOT NULL DEFAULT 'x';\nCREATE INDEX CONCURRENTLY i ON creators (bio);", { runnerSetsTimeouts: false }).includes('missing-lock-timeout'));
  assert.ok(rules("SET lock_timeout = '3s';\nALTER TABLE creators ADD COLUMN bio text NOT NULL DEFAULT 'x';\nCREATE INDEX CONCURRENTLY i ON creators (bio);", { runnerSetsTimeouts: false }).includes('missing-statement-timeout'));
});

test('sql-safety fold: the expand/contract shapes, own-table statements and SQL inside strings or $$ bodies pass', () => {
  for (const sql of [
    'ALTER TABLE creators ADD COLUMN bio text;',
    "ALTER TABLE creators ADD COLUMN tier text NOT NULL DEFAULT 'free';",
    'CREATE INDEX CONCURRENTLY idx_c ON creators (handle);',
    'CREATE TABLE tips (id bigint PRIMARY KEY, cents bigint NOT NULL);\nCREATE INDEX idx_tips ON tips (cents);\nALTER TABLE tips ALTER COLUMN cents SET NOT NULL;\nDROP TABLE tips;',
    "COMMENT ON TABLE creators IS 'DROP TABLE x; ALTER TABLE y DROP COLUMN z';\nINSERT INTO t VALUES ('CREATE INDEX i ON t(a)');",
    'ALTER TABLE creators DROP CONSTRAINT creators_old_check;',
  ]) assert.deepEqual(rules(T + sql), [], sql);
});

test('sql-safety fold: quoted and schema-qualified names are seen; an allow needs a real reason and the right rule', () => {
  assert.ok(rules(T + 'DROP TABLE public."Creators";').includes('drop-table'));
  assert.ok(rules(T + 'ALTER TABLE ONLY public.creators ALTER COLUMN a SET DATA TYPE int;').includes('alter-column-type'));
  assert.deepEqual(rules(`${T}-- ${O.allowMarker} allow drop-table table was never read by N-1, see PR 2890\nDROP TABLE old;`), []);
  assert.deepEqual(rules(`${T}-- ${O.allowMarker} allow drop-table ok\nDROP TABLE old;`), ['drop-table']);
  assert.deepEqual(rules(`${T}-- ${O.allowMarker} allow drop-column table was never read by N-1\nDROP TABLE old;`), ['drop-table']);
  assert.equal(statements("SELECT ';'; SELECT 2; -- ; x\n SELECT $a$;$a$;").length, 3);
});

test('discovery is recursive: per-database folders under a migrations tree are each their own folder (never 0 files)', async () => {
  const root = repo({
    'db/migrations/box/0001_a.sql': 'create table a (id int);',
    'db/migrations/box/0002_b.sql': 'alter table a alter column id set not null;',
    'db/migrations/platform/0001_a.sql': 'create table p (id int);',
    'db/schema/0001_not_a_migration.sql': 'drop table x;',
  });
  const r = await runGates(root, parseConfig({}), { only: ['migrations-forward'], today: '2026-12-09', workers: 0 });
  assert.equal(r.metrics['migrations-forward']?.['dirs'], 2);
  assert.equal(r.metrics['migrations-forward']?.['migrations'], 3);
  assert.ok(r.findings.some((f) => f.rule === 'migrations/set-not-null' && f.file === 'db/migrations/box/0002_b.sql'));
  assert.ok(!r.findings.some((f) => f.file.startsWith('db/schema/')), 'a .sql outside any migrations tree is not a migration');
});

test('frozenLedger: shipped hits stay quiet; a new hit, an edited shipped file and a missing ledger are red', async () => {
  const shipped = 'alter table a alter column id set not null;\n';
  const ledger = buildFrozenLedger([{ path: 'db/migrations/0001_a.sql', text: shipped }], { ...O, runnerSetsTimeouts: false });
  const want = lintMigration(shipped, { ...O, runnerSetsTimeouts: false }).map((h) => `${h.rule}@${h.line}`);
  assert.ok(want.includes('set-not-null@1'));
  assert.deepEqual(ledger['db/migrations/0001_a.sql'], { sha256: createHash('sha256').update(shipped).digest('hex'), hits: want });
  const files = { 'db/migrations/0001_a.sql': shipped, 'db/migrations/0002_b.sql': 'drop table a;\n', 'ledger.json': JSON.stringify(ledger) };
  const cfg = parseConfig({ migrations: { frozenLedger: 'ledger.json', dirs: [{ dir: 'db/migrations', runnerSetsTimeouts: true }] } });
  const run = async (f: Record<string, string>): Promise<string[]> =>
    (await runGates(repo(f), cfg, { only: ['migrations-forward'], today: '2026-12-09', workers: 0 })).findings.map((x) => `${x.rule} ${x.file}`).toSorted();
  assert.deepEqual(await run(files), ['migrations/drop-table db/migrations/0002_b.sql'], 'the pinned file is quiet; the new file is not');
  assert.deepEqual(await run({ ...files, 'db/migrations/0001_a.sql': `${shipped}-- edited\n` }), ['migrations/drop-table db/migrations/0002_b.sql', 'migrations/frozen-edited db/migrations/0001_a.sql', 'migrations/set-not-null db/migrations/0001_a.sql']);
  const { 'ledger.json': _gone, ...noLedger } = files;
  assert.ok((await run(noLedger)).includes('migrations/frozen-ledger ledger.json'));
});
