import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { guardMigration, splitSql } from './sql-safety-gate.ts'
import { checkSqlNative, type NativeSqlOptions } from './sqlcheck-native.ts'

const dir = mkdtempSync(join(tmpdir(), 'sqlcheck-'))
after(() => rmSync(dir, { recursive: true, force: true }))

function build(): string {
  const target = process.env['CARGO_TARGET_DIR'] ?? join(dir, 'build')
  const cwd = fileURLToPath(new URL('../../crates/siso-sqlcheck/', import.meta.url))
  const r = spawnSync('cargo', ['build', '--locked', '--offline'], {
    cwd, encoding: 'utf8', env: { ...process.env, CARGO_TARGET_DIR: target, TZ: 'UTC' },
  })
  assert.equal(r.status, 0, r.error?.message ?? r.stderr)
  return join(target, 'debug', 'siso-sqlcheck')
}
const binary = process.env['SISO_SQLCHECK'] ?? build()
type Settings = Omit<NativeSqlOptions, 'files' | 'binary' | 'cwd'>
function scan(source: string | readonly string[], settings: Settings = {}) {
  const cwd = mkdtempSync(join(dir, 'case-'))
  const files = (typeof source === 'string' ? [source] : source).map((sql, i) => {
    const name = `${i}.sql`
    writeFileSync(join(cwd, name), sql)
    return name
  })
  return checkSqlNative({ binary, cwd, files, ...settings })
}
const rules = (source: string | readonly string[], settings: Settings = {}) => scan(source, settings).findings.map(f => f.rule)
const index = 'CREATE INDEX ix ON events (id);'
const concurrent = 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ix ON events USING btree (id);'
const protectedRule = 'PROTECTED_TABLE_MUTATION'

test('transaction boundaries, chained commit, rollback, and per-file freshness', () => {
  assert.deepEqual(rules(`BEGIN; ${concurrent} COMMIT AND CHAIN; DROP INDEX CONCURRENTLY IF EXISTS ix; ROLLBACK; ${concurrent}`),
    ['NO_TX_AROUND_CONCURRENTLY', 'NO_TX_AROUND_CONCURRENTLY'])
  assert.deepEqual(rules([`CREATE TABLE events (id bigint); ${index}`, index]), ['INDEX_NOT_CONCURRENTLY'])
  assert.deepEqual(rules(`BEGIN; CREATE TABLE events (id int); ROLLBACK; ${index}`), ['INDEX_NOT_CONCURRENTLY'])
  assert.deepEqual(rules(`CREATE TABLE IF NOT EXISTS events (id int); ${index}`), ['INDEX_NOT_CONCURRENTLY'])
})

test('multi-action ALTER separates defaults, decimal types and volatile calls', () => {
  const sql = `ALTER TABLE app.t
    ADD COLUMN IF NOT EXISTS a int NOT NULL, ADD b numeric(10,2) DEFAULT 1.5 NOT NULL,
    ADD c uuid NOT NULL DEFAULT gen_random_uuid(), ADD d text DEFAULT 'x'::text NOT NULL,
    ADD e timestamptz NOT NULL DEFAULT now(), ADD f int NOT NULL DEFAULT NULL,
    ADD CONSTRAINT valid_b CHECK (b IN (1,2)) NOT VALID;`
  const r = scan(sql, { additive: true })
  assert.deepEqual(r.findings.map(f => f.rule), Array(3).fill('ADD_NOT_NULL_WITHOUT_DEFAULT'))
  assert.deepEqual(r.catalog.tables[0]?.constraints.at(-1), { name: 'valid_b', kind: 'check', valid: false })
})

test('additive mode catches shorthand drops, type changes, constraints and object drops', () => {
  const sql = `ALTER TABLE t ALTER COLUMN a TYPE text USING a::text, DROP b, DROP CONSTRAINT IF EXISTS c;
    DROP TABLE IF EXISTS app.old; DROP VIEW v; DROP SCHEMA s CASCADE; DROP FUNCTION f(int, text); TRUNCATE t;`
  assert.deepEqual(rules(sql, { additive: true }), ['NON_ADDITIVE_ALTER', 'DESTRUCTIVE_DROP', 'NON_ADDITIVE_ALTER',
    ...Array(5).fill('DESTRUCTIVE_DROP')])
  assert.deepEqual(rules('ALTER TABLE t ALTER COLUMN a TYPE bigint; DROP VIEW v;'), [])
})

test('lock modes include the implicit ACCESS EXCLUSIVE default', () => {
  assert.deepEqual(rules('LOCK TABLE t; LOCK x IN EXCLUSIVE MODE; LOCK TABLE y IN ACCESS EXCLUSIVE MODE NOWAIT; LOCK z IN ROW SHARE MODE;'),
    Array(3).fill('LOCK_TABLE_EXCLUSIVE'))
})

test('all targets, writable CTEs, aliases, and nested WHEREs', () => {
  const sql = `DELETE FROM ONLY app.devices AS d WHERE d.id = 1;
    DELETE FROM app.devices USING (SELECT * FROM logs WHERE ok) l;
    WITH gone AS (DELETE FROM sessions WHERE (1 = 1) RETURNING id) SELECT * FROM gone;
    TRUNCATE scratchpad, ONLY app.devices RESTART IDENTITY;
    DROP TABLE app.devices;`
  assert.deepEqual(rules(sql, { protectedTables: ['app.devices', 'scratchpad'] }), Array(5).fill(protectedRule))
})

test('privileges distinguish PUBLIC grantees, role grants, grant option and revocations', () => {
  const sql = `GRANT SELECT ON public.t TO reader;
    GRANT INSERT, UPDATE ON public.t TO writer, PUBLIC;
    GRANT SELECT ON t TO reader WITH GRANT OPTION;
    GRANT SUPERUSER TO elevated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO PUBLIC;
    REVOKE GRANT OPTION FOR TRUNCATE ON app.t FROM PUBLIC;`
  assert.deepEqual(rules(sql), Array(4).fill('GRANT_SUPERUSER_OR_PUBLIC'))
})

test('RLS is checked after ordered catalog changes, honoring exemptions and rollback', () => {
  const r = scan([
    'CREATE TABLE app."Queue" ("a""b" bigint PRIMARY KEY, payload text); CREATE TABLE logs(id int);',
    'ALTER TABLE app."Queue" ENABLE ROW LEVEL SECURITY; CREATE POLICY visible ON app."Queue" USING (true);',
    'CREATE TEMP TABLE staging (id int); CREATE TABLE open_data(id int); BEGIN; ALTER TABLE open_data ENABLE ROW LEVEL SECURITY; ROLLBACK;',
  ], { requireRls: true, rlsExempt: ['logs'] })
  assert.equal(r.files, 3)
  assert.deepEqual(r.catalog.tables[0], { schema: 'app', table: 'Queue', columns: ['a"b', 'payload'],
    constraints: [{ name: null, kind: 'primary key', valid: true }], policies: ['visible'], rls: true })
  assert.deepEqual(r.findings.map(f => [f.file, f.line, f.rule]), [['2.sql', 1, 'MISSING_RLS_ENABLE']])
})

test('nested comments and PL/pgSQL bodies cannot split SQL or inject markers', () => {
  const sql = String.raw`/* outer /* inner */ DELETE FROM sessions; */
CREATE FUNCTION audit() RETURNS trigger AS $body2$
BEGIN DELETE FROM sessions; RETURN NEW; END;
$body2$ LANGUAGE plpgsql;
DO $$ BEGIN TRUNCATE auth.users; END $$;
SELECT 'it''s; DELETE FROM sessions;', E'a\'; DROP TABLE x;', "a"";b";
CREATE TRIGGER audit BEFORE TRUNCATE ON t FOR EACH STATEMENT EXECUTE FUNCTION audit();
SELECT $$-- sql-safety: allow INDEX_NOT_CONCURRENTLY hidden$$;
${index}`
  const r = scan(sql, { additive: true })
  assert.equal(r.statements, 6)
  assert.deepEqual(r.findings.map(f => [f.rule, f.line]), [['INDEX_NOT_CONCURRENTLY', 9]])
})

test('exact pragmas apply only to the same line or contiguous comments and require a reason', () => {
  const allow = '-- sql-safety: allow INDEX_NOT_CONCURRENTLY small migration'
  const r = scan(`${allow}\n-- reviewed\n${index}\n${index} ${allow}\n${allow}\n\n${index}
-- sql-safety: allow INDEX_NOT_CONCURRENTLY
${index}
-- sql-safety: allow INDEX_NOT_CONCURRENTLY_EXTRA wrong name
${index}`)
  assert.deepEqual(r.allowed.map(f => [f.line, f.reason]), [[3, 'small migration'], [4, 'small migration']])
  assert.deepEqual(r.findings.map(f => f.line), [7, 8, 9, 11])
  assert.equal(r.findings[1]?.rule, 'allow-without-reason')
})

test('guard parity on planted mass sign-out, additive twin, RLS and scoped mutations', () => {
  const cases = [
    [
      "SET lock_timeout = '3s';", "SET statement_timeout = '60s';",
      'DELETE FROM sessions;', 'TRUNCATE auth_tokens;',
      'UPDATE users SET capability_epoch = capability_epoch + 1;',
    ].join('\n'),
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS epoch bigint;',
    'UPDATE auth.users SET enabled = true;\nDELETE FROM "Auth_Tokens" WHERE true;\nALTER TABLE accounts DISABLE ROW LEVEL SECURITY;',
    'DELETE FROM sessions WHERE id = 7; UPDATE users SET token_version = 1 WHERE id = 2;',
    'CREATE TABLE tmp_sessions (id int); DELETE FROM tmp_sessions; DROP TABLE tmp_sessions;',
    'DROP SCHEMA billing CASCADE; DROP TABLE legacy_orders; TRUNCATE TABLE ONLY app.events;',
    "SELECT 'TRUNCATE sessions'; REVOKE TRUNCATE ON app.t FROM PUBLIC;",
  ]
  for (const sql of cases) {
    const expected = guardMigration(sql, '0.sql').map(f => [f.line,
      f.rule.startsWith('protected-') || f.message.startsWith('auth_tokens:') ? protectedRule : f.rule])
    const actual = scan(sql)
    assert.equal(actual.statements, splitSql(sql).length)
    assert.deepEqual(actual.findings.map(f => [f.line, f.rule]), expected, sql)
  }
  const body = 'DO $$ BEGIN DELETE FROM api_keys; END $$;'
  assert.equal(guardMigration(body, '0.sql').length, 1)
  assert.deepEqual(rules(body), [])
})

test('usage, unreadable input, incomplete statements and invalid transactions fail closed', () => {
  for (const sql of ['-- empty', 'BEGIN;', 'COMMIT;', 'DROP TABLE', 'SELECT $tag$;', '/* open', 'ALTER TABLE t ADD COLUMN x',
    'CREATE INDEX i ON t (', 'DELETE FROM t WHERE', 'bad sql']) assert.throws(() => scan(sql), /siso-sqlcheck:/, sql)
  for (const args of [[], ['--bogus'], [join(dir, 'missing.sql')]]) assert.equal(spawnSync(binary, args).status, 2)
  assert.throws(() => checkSqlNative({ binary: join(dir, 'missing'), files: ['x.sql'] }), /ENOENT/)
})
