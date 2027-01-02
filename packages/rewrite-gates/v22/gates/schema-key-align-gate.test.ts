import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { SQL_FILE_PREFILTER, checkSchemaKeyAlign, checkSchemaKeyAlignAt, schemaFacts } from './schema-key-align-gate.ts';
import { jsonReads, jsonRowsetAliases, jsonWrites, tableRefs } from './sql-facts.ts';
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

  test('unicode and hex escaped SQL keywords never bypass the pre-filter or lexer', () => {
    assert.equal(SQL_FILE_PREFILTER.test('export const label = "hello world";'), false);
    assert.equal(SQL_FILE_PREFILTER.test('export const q = "\\u0073elect id from bad_table";'), true);
    assert.equal(SQL_FILE_PREFILTER.test('export const q = "\\x73elect id from bad_table";'), true);

    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_a.sql': 'CREATE TABLE table_a (id int);',
      'src/unicode.ts': 'export const q = "\\u0073elect id from bad_table";\n',
      'src/braced.ts': 'export const q = "\\u{73}elect id from braced_bad";\n',
      'src/hex.ts': 'export const q = "\\x73elect id from hex_bad";\n',
      'src/escaped_slash.ts': "export const q = `INSERT INTO table_a (id) VALUES ('\\\\x00'::bytea)`;\n",
    }), opts);
    assert.deepEqual(r.findings.map((f) => f.subject).toSorted(), ['src/braced.ts:1', 'src/hex.ts:1', 'src/unicode.ts:1']);
    assert.deepEqual(codes(r), ['unknown-table', 'unknown-table', 'unknown-table']);
  });

  test('monotonic line cursor reports exact lines across multiple and multi-line SQL literals', () => {
    const src = [
      "export const a = 'SELECT id FROM miss_one';",
      'const filler = 1;',
      'const b = `',
      '  SELECT id',
      '  FROM miss_two',
      '`;',
      "export const c = 'SELECT id FROM miss_three';",
      "export const d = 'SELECT id FROM miss_four';",
      'const tail = 2;',
    ].join('\n');
    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_a.sql': 'CREATE TABLE table_a (id int);',
      'src/multi.ts': src,
    }), opts);
    assert.deepEqual(r.findings.map((f) => f.subject), ['src/multi.ts:1', 'src/multi.ts:3', 'src/multi.ts:7', 'src/multi.ts:8']);
  });

  test('git blob cache speeds warm runs and fails closed on dirty, staged, symlink, deleted, untracked, and corrupt cache', () => {
    const t = tempTree({
      'db/migrations/0001_a.sql': 'CREATE TABLE table_a (id int);',
      'src/clean.ts': "export const q = 'SELECT id FROM table_a';\n",
      'src/edit.ts': "export const q = 'SELECT id FROM table_a';\n",
      'src/stage.ts': "export const q = 'SELECT id FROM table_a';\n",
      'src/drop.ts': "export const q = 'SELECT id FROM removed_ghost';\n",
      'src/link.ts': "export const q = 'SELECT id FROM link_ghost';\n",
      'src/ignored.test.ts': "export const q = 'SELECT id FROM test_ghost';\n",
    });
    const cacheDir = join(t.dir, '.out', 'cache');
    const noCacheDir = join(t.dir, '.out', 'no-cache');
    const roCacheDir = join(t.dir, '.out', 'ro-cache');
    const targetOutside = join(t.dir, '.out', 'symlink-target.txt');
    after(() => {
      try {
        chmodSync(roCacheDir, 0o755);
      } catch {
        // Directory may not have been created on early assertion failure.
      }
      t.cleanup();
    });

    mkdirSync(join(t.dir, '.out'), { recursive: true });
    writeFileSync(targetOutside, "export const q = 'SELECT id FROM symlink_ghost';\n");
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', t.dir, ...args], { stdio: 'ignore' });
    };
    git('init');
    git('config', 'user.name', 'gate-test');
    git('config', 'user.email', 'gate-test@localhost');
    git('add', 'db/migrations/0001_a.sql', 'src/clean.ts', 'src/edit.ts', 'src/stage.ts', 'src/drop.ts', 'src/link.ts', 'src/ignored.test.ts');
    git('commit', '-m', 'init');

    const cacheEnv = { SISO_GATES_CACHE_DIR: cacheDir };
    const first = checkSchemaKeyAlignAt(t.dir, opts, cacheEnv);
    assert.deepEqual(first.findings.map((f) => f.subject), ['src/drop.ts:1', 'src/link.ts:1']);
    assert.equal(existsSync(join(cacheDir, 'v22-schema-facts-v1.json')), true);

    // Warm run produces identical result.
    const warm = checkSchemaKeyAlignAt(t.dir, opts, cacheEnv);
    assert.deepEqual(warm, first);

    // SISO_GATES_NO_CACHE=1 never writes to cache dir.
    const bypass = checkSchemaKeyAlignAt(t.dir, opts, { SISO_GATES_CACHE_DIR: noCacheDir, SISO_GATES_NO_CACHE: '1' });
    assert.deepEqual(bypass, first);
    assert.equal(existsSync(join(noCacheDir, 'v22-schema-facts-v1.json')), false);

    // Unset cache env vars write nothing.
    const unset = checkSchemaKeyAlignAt(t.dir, opts, {});
    assert.deepEqual(unset, first);

    // Dirty (unstaged, same byte length as table_a), staged, deleted, symlink replacement, and untracked file.
    writeFileSync(join(t.dir, 'src/edit.ts'), "export const q = 'SELECT id FROM dirty_b';\n");
    writeFileSync(join(t.dir, 'src/stage.ts'), "export const q = 'SELECT id FROM staged_ghost';\n");
    git('add', 'src/stage.ts');
    rmSync(join(t.dir, 'src/drop.ts'));
    rmSync(join(t.dir, 'src/link.ts'));
    symlinkSync(targetOutside, join(t.dir, 'src/link.ts'));
    writeFileSync(join(t.dir, 'src/untracked.ts'), "export const q = 'SELECT id FROM untracked_ghost';\n");

    const afterMut = checkSchemaKeyAlignAt(t.dir, opts, cacheEnv);
    assert.deepEqual(afterMut.findings.map((f) => f.subject), ['src/edit.ts:1', 'src/stage.ts:1', 'src/untracked.ts:1']);

    // Corrupt cache fails closed and still reports exact findings.
    writeFileSync(join(cacheDir, 'v22-schema-facts-v1.json'), '{not-valid-json');
    const corrupt = checkSchemaKeyAlignAt(t.dir, opts, cacheEnv);
    assert.deepEqual(corrupt, afterMut);

    // Read-only cache dir never throws or breaks results.
    mkdirSync(roCacheDir, { recursive: true });
    chmodSync(roCacheDir, 0o555);
    const ro = checkSchemaKeyAlignAt(t.dir, opts, { SISO_GATES_CACHE_DIR: roCacheDir });
    assert.deepEqual(ro, afterMut);
  });
});

describe('schema-key-align-gate expression FROM and PL/pgSQL INTO', () => {
  test('EXTRACT/TRIM/SUBSTRING/OVERLAY ignore argument FROM with nested parens, keeping subqueries', () => {
    const okQueries = [
      'SELECT EXTRACT(EPOCH FROM started_at) FROM app.rooms', 'SELECT EXTRACT(EPOCH FROM now() - started_at) FROM app.rooms',
      'SELECT EXTRACT(DAY FROM COALESCE(ended_at, created_at)) FROM app.rooms', 'SELECT EXTRACT(EPOCH FROM EXTRACT(DAY FROM started_at)) FROM app.rooms',
      "SELECT TRIM(BOTH ' ' FROM col), TRIM(LEADING '0' FROM lower(col)) FROM app.rooms",
      'SELECT SUBSTRING(col FROM 1 FOR 3), SUBSTRING(lower(col) FROM start_pos FOR len) FROM app.rooms',
      'SELECT OVERLAY(col PLACING replacement FROM start_pos FOR len) FROM app.rooms',
    ];
    for (const q of okQueries) assert.deepEqual(tableRefs(q), ['rooms'], q);
    const nested = 'SELECT EXTRACT(EPOCH FROM started_at - (SELECT asked_at FROM app.rooms)) FROM app.items';
    assert.deepEqual(tableRefs(nested), ['rooms', 'items']);
    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_a.sql': 'CREATE TABLE app.rooms (id int, asked_at timestamptz); CREATE TABLE app.items (id int, started_at timestamptz, col text);',
      'src/ok.ts': `export const q = \`${nested}\`;\nexport const t = "SELECT TRIM(BOTH ' ' FROM col), SUBSTRING(col FROM 1 FOR 3) FROM app.items";\n`,
      'src/bad.ts': "export const q1 = `SELECT EXTRACT(EPOCH FROM started_at - (SELECT asked_at FROM missing_table)) FROM app.items`;\n"
        + "export const q2 = `SELECT TRIM(' ' FROM (SELECT col FROM missing_trim)) FROM app.items`;\n",
    }), opts);
    assert.deepEqual(codes(r), ['unknown-table', 'unknown-table']);
    assert.deepEqual(r.findings.map((f) => f.message.match(/"([^"]+)"/)?.[1]), ['missing_table', 'missing_trim']);
  });
  test('PL/pgSQL INTO variables are ignored; table-target INTO, DML and CTEs stay accurate', () => {
    const plpgsql = ['DO $$ DECLARE v_a uuid; v_i uuid; BEGIN SELECT id INTO v_a FROM app.users;',
      'INSERT INTO app.items (owner_id) VALUES (v_a) RETURNING id INTO v_i; END $$;'].join(' ');
    const cases: [string, string[]][] = [
      [plpgsql, ['users', 'items']], ['SELECT id INTO STRICT v_a FROM app.users', ['users']],
      ['SELECT col INTO v_rec.field FROM app.users', ['users']], ['UPDATE app.items SET x = 1 WHERE id = $1 RETURNING id INTO v_i', ['items']],
      ['DELETE FROM app.items WHERE id = $1 RETURNING id INTO STRICT v_i', ['items']], ['SELECT id INTO TABLE tbl_t FROM app.users', ['tbl_t', 'users']],
      ['SELECT id INTO TEMP TABLE tmp_t FROM app.users', ['tmp_t', 'users']], ['SELECT id INTO UNLOGGED TABLE ul_t FROM app.users', ['ul_t', 'users']],
      ['INSERT INTO missing_tbl VALUES (1)', ['missing_tbl']], ['MERGE INTO missing_tbl USING app.users ON true', ['missing_tbl']],
      ['SELECT * FROM missing_tbl', ['missing_tbl']], ['UPDATE missing_tbl SET a = 1', ['missing_tbl']],
      ['DELETE FROM missing_tbl', ['missing_tbl']], ['SELECT * FROM app.users JOIN missing_tbl ON true', ['users', 'missing_tbl']],
      ['WITH recent AS (SELECT id FROM app.users) SELECT * FROM recent', ['users']],
      ['WITH RECURSIVE t AS (SELECT id FROM app.users UNION ALL SELECT id FROM t) SELECT * FROM t', ['users']],
      ['WITH a AS (SELECT id FROM app.users), b AS (SELECT id FROM a) INSERT INTO app.items SELECT id FROM b', ['users', 'items']],
    ];
    for (const [sql, expected] of cases) assert.deepEqual(tableRefs(sql), expected, sql);
    assert.equal(tableRefs('FETCH NEXT FROM cur INTO v_row').includes('v_row'), false);
    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_a.sql': 'CREATE TABLE app.users (id uuid); CREATE TABLE app.items (id uuid, owner_id uuid);',
      'src/ok.ts': `export const q = \`${plpgsql}\`;\n`, 'src/bad.ts': `export const q = \`${plpgsql.replace('app.items', 'app.nonexistent')}\`;\n`,
    }), opts);
    assert.deepEqual(codes(r), ['unknown-table']);
    assert.deepEqual(r.findings.map((f) => [f.subject, f.message.match(/"([^"]+)"/)?.[1]]), [['src/bad.ts:1', 'nonexistent']]);
  });
});

describe('schema-key-align-gate jsonb rowset aliases', () => {
  test('ignores rowset aliases from jsonb_array_elements, json_array_elements, jsonb_each and json_each', () => {
    const qWrite = [
      'UPDATE jobs j SET items = (',
      "  SELECT jsonb_agg(CASE WHEN p->>'key' = $1 THEN p || jsonb_build_object('width', $2) ELSE p END ORDER BY ord)",
      '  FROM jsonb_array_elements(j.items) WITH ORDINALITY AS photos(p, ord)',
      ')',
    ].join('\n');
    const qReadPayments = 'SELECT 1 FROM jobs, jsonb_array_elements(payments) p WHERE (p->>\'amount\')::bigint > 0';
    const qReadNested = [
      'SELECT 1 FROM invoices i,',
      "jsonb_array_elements(CASE WHEN jsonb_typeof(i.payments) = 'array' THEN i.payments ELSE '[]'::jsonb END) p(elem)",
      "WHERE p.elem->>'id' IS NULL",
    ].join('\n');
    const qReadI = "SELECT 1 FROM jobs j, jsonb_array_elements(j.items) i WHERE i->>'key' = $1";
    const qReadJson = "SELECT 1 FROM jobs j, json_array_elements(j.items::json) AS e WHERE e->>'name' = $1";
    const qReadEach = "SELECT 1 FROM jobs, jsonb_each(doc) AS kv(k, v) WHERE v->>'status' = 'active'";
    const qReadEachText = "SELECT 1 FROM jobs, json_each(doc::json) AS kv(k, v) WHERE kv.v->>'kind' = 'note'";
    const qSetRowset = 'UPDATE jobs j SET items = (SELECT jsonb_agg(jsonb_set(p, \'{height}\', $1)) FROM jsonb_array_elements(j.items) p)';

    assert.deepEqual([...jsonRowsetAliases(qWrite)], ['p']);
    assert.deepEqual([...jsonRowsetAliases(qReadPayments)], ['p']);
    assert.deepEqual([...jsonRowsetAliases(qReadNested)], ['elem']);
    assert.deepEqual([...jsonRowsetAliases(qReadI)], ['i']);
    assert.deepEqual([...jsonRowsetAliases(qReadJson)], ['e']);
    assert.deepEqual([...jsonRowsetAliases(qReadEach)], ['v']);
    assert.deepEqual([...jsonRowsetAliases(qReadEachText)], ['v']);
    assert.deepEqual([...jsonRowsetAliases(qSetRowset)], ['p']);

    const writes = new Map<string, Set<string>>();
    jsonWrites(qWrite, writes);
    jsonWrites(qSetRowset, writes);
    assert.equal(writes.has('p'), false);

    assert.deepEqual(jsonReads(qReadPayments), []);
    assert.deepEqual(jsonReads(qReadNested), []);
    assert.deepEqual(jsonReads(qReadI), []);
    assert.deepEqual(jsonReads(qReadJson), []);
    assert.deepEqual(jsonReads(qReadEach), []);
    assert.deepEqual(jsonReads(qReadEachText), []);

    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_init.sql': 'CREATE TABLE jobs (id int, items jsonb, payments jsonb, doc jsonb); CREATE TABLE invoices (id int, payments jsonb);',
      'src/a.ts': `export const w = \`${qWrite}\`;\nexport const s = \`${qSetRowset}\`;\n`,
      'src/b.ts': [
        `export const q1 = \`${qReadPayments}\`;`,
        `export const q2 = \`${qReadNested}\`;`,
        `export const q3 = \`${qReadI}\`;`,
        `export const q4 = \`${qReadJson}\`;`,
        `export const q5 = \`${qReadEach}\`;`,
        `export const q6 = \`${qReadEachText}\`;`,
      ].join('\n'),
    }), opts);
    assert.deepEqual(codes(r), []);
    assert.equal(r.ok, true);
  });

  test('ignores string literals inside rowset arguments and handles quoted aliases', () => {
    const qQuoted = 'SELECT 1 FROM jobs, jsonb_array_elements(COALESCE(items, \'()\')) AS "Rows"("Elem", ord) WHERE "Elem"->>\'id\' = $1';
    assert.deepEqual([...jsonRowsetAliases(qQuoted)], ['elem']);
    assert.deepEqual(jsonReads(qQuoted), []);
  });

  test('still catches unknown-json-key on real columns and never treats SQL keywords as aliases', () => {
    const qUnaliased = "SELECT 1 FROM jobs, jsonb_array_elements(items) WHERE payload->>'typo_key' = 'x'";
    assert.deepEqual([...jsonRowsetAliases(qUnaliased)], []);

    const qMixed = "SELECT 1 FROM jobs j, jsonb_array_elements(j.items) p WHERE p->>'id' = '1' AND payload->>'typo_key' = 'x'";
    assert.deepEqual([...jsonRowsetAliases(qMixed)], ['p']);
    assert.deepEqual(jsonReads(qMixed), [{ column: 'payload', key: 'typo_key' }]);

    const qWriteReal = [
      "UPDATE jobs SET payload = jsonb_set(payload, '{valid_key}', '\"ok\"');",
      "UPDATE jobs SET payload = payload || jsonb_build_object('extra_key', $1);",
    ].join('\n');
    const writes = new Map<string, Set<string>>();
    jsonWrites(qWriteReal, writes);
    assert.deepEqual([...(writes.get('payload') ?? [])].toSorted(), ['extra_key', 'valid_key']);

    const r = checkSchemaKeyAlign(tree({
      'db/migrations/0001_init.sql': 'CREATE TABLE jobs (id int, items jsonb, payload jsonb);',
      'src/writes.ts': `export const w = \`${qWriteReal}\`;\n`,
      'src/bad_mixed.ts': `export const q = \`${qMixed}\`;\n`,
      'src/bad_unaliased.ts': `export const q = \`${qUnaliased}\`;\n`,
    }), opts);
    assert.deepEqual(codes(r), ['unknown-json-key', 'unknown-json-key']);
    assert.deepEqual(r.findings.map((f) => f.subject).toSorted(), ['src/bad_mixed.ts:1', 'src/bad_unaliased.ts:1']);
    assert.match(r.findings[0]?.message ?? '', /extra_key, valid_key/);
  });
});
