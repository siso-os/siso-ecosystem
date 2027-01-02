import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkSchemaKeyAlign } from './schema-key-align-gate.ts';
import { jsonReads, jsonRowsetAliases, jsonWrites } from './sql-facts.ts';
import { codes, tree } from './test-util.ts';

const opts = { migrationRoots: ['db/migrations'], externalTables: ['spatial_ref_sys'] };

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
