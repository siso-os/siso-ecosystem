import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { checkSchemaKeyAlign, checkSchemaKeyAlignAt, schemaFacts } from './schema-key-align-gate.ts';
import { tableRefs } from './sql-facts.ts';
import { extractStrings } from './ts-strings.ts';
import { codes, tempTree, tree } from './test-util.ts';

const opts = { migrationRoots: ['db/migrations'], externalTables: ['spatial_ref_sys'] };
const migrations = {
  'db/migrations/0001_init.sql': [
    '-- payments ledger',
    'CREATE TABLE IF NOT EXISTS public.payments (id bigint, meta jsonb NOT NULL DEFAULT \'{"paymentId": null}\');',
    'CREATE TABLE old_events (id int);',
  ].join('\n'),
  'db/migrations/0002_rename.sql': "ALTER TABLE old_events RENAME TO events;\nUPDATE payments SET meta = jsonb_set(meta, '{source}', '\"x\"');",
};

describe('schema-key-align-gate', () => {
  test('lexer extracts strings and templates, skipping comments and regex literals', () => {
    const lits = extractStrings("const a = 'x'; // 'no'\nconst r = /'/g; const t = `SELECT ${id} FROM t`;");
    assert.deepEqual(lits.map((l) => l.text), ['x', 'SELECT $X FROM t']);
  });

  test('table refs skip CTEs, functions, FOR UPDATE and EXTRACT(... FROM col)', () => {
    const sql = 'WITH recent AS (SELECT 1) SELECT extract(epoch FROM created_at) FROM recent r JOIN payments p ON true, unnest($1) FOR UPDATE';
    assert.deepEqual(tableRefs(sql), ['payments']);
  });

  test('replays create, rename and jsonb writes in migration order', () => {
    const f = schemaFacts(tree(migrations), opts.migrationRoots);
    assert.deepEqual([...f.tables].toSorted(), ['events', 'payments']);
    assert.deepEqual([...(f.jsonKeys.get('meta') ?? [])].toSorted(), ['paymentId', 'source']);
  });

  test('passes when runtime SQL uses created tables and written keys', () => {
    const r = checkSchemaKeyAlign(tree({
      ...migrations,
      'src/repo.ts': "export const q = `SELECT p.meta->>'paymentId' FROM payments p JOIN events e ON e.id = p.id WHERE p.id = ${'$1'}`;\n",
      'src/geo.ts': "export const g = 'SELECT 1 FROM spatial_ref_sys';\n",
    }), opts);
    assert.deepEqual(codes(r), []);
    assert.equal(r.ok, true);
  });

  test('FAILS when runtime queries table_b while the migration created table_a', () => {
    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_a.sql': 'CREATE TABLE table_a (id int);',
      'src/repo.ts': "export const q = 'SELECT id FROM table_b';\n",
    }), opts);
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['unknown-table']);
    assert.equal(r.findings[0]?.subject, 'src/repo.ts:1');
  });

  test('FAILS when runtime reads key id while migrations only write paymentId', () => {
    const r = checkSchemaKeyAlign(tree({ ...migrations, 'src/repo.ts': "\nexport const q = \"SELECT meta->>'id' FROM payments\";\n" }), opts);
    assert.deepEqual(codes(r), ['unknown-json-key']);
    assert.match(r.findings[0]?.message ?? '', /paymentId/);
  });

  test('FAILS on a table a later migration renamed away', () => {
    const r = checkSchemaKeyAlign(tree({ ...migrations, 'src/repo.ts': "export const q = 'DELETE FROM old_events';\n" }), opts);
    assert.deepEqual(codes(r), ['unknown-table']);
    assert.match(r.findings[0]?.message ?? '', /renamed to events/);
  });

  test('ignores test files and reads a real tree', () => {
    const t = tempTree({ ...migrations, 'src/a.test.ts': "const q = 'SELECT 1 FROM nowhere';\n", 'src/b.ts': "const q = 'INSERT INTO ghosts VALUES (1)';\n" });
    after(() => t.cleanup());
    const r = checkSchemaKeyAlignAt(t.dir, opts);
    assert.deepEqual(r.findings.map((f) => f.subject), ['src/b.ts:1']);
  });
});

describe('schema-key-align-gate prose and literals', () => {
  test('prose that starts with Delete/Update and words inside SQL string literals are not table refs', () => {
    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_a.sql': 'CREATE TABLE app.items (id int, note text);',
      'src/a.ts': [
        "const q = `INSERT INTO app.items (id, note) VALUES ($1, 'Added from the board') RETURNING id`;",
        "const msg = `Delete the import from sites/${x}/ and move it`;",
        "const h = 'CREATE TABLE IF NOT EXISTS public.applied_log (f text)';",
        "const w = 'INSERT INTO public.applied_log VALUES ($1)';",
      ].join('\n'),
    }), opts);
    assert.deepEqual(codes(r), []);
  });
});
