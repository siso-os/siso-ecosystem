import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { field, parseJson } from '../../../contract/contract.api.ts';

const read = (file: string, key: string): unknown[] => {
  const rows = field(parseJson(readFileSync(resolve(import.meta.dirname, '../../../..', file), 'utf8')), key);
  assert.ok(Array.isArray(rows), file);
  return rows;
};
const graph = 'packages/think/fixtures/seed-problem-taxonomy.json';
const retired = 'corpus/RETIRED-CLAIMS.json';
const nodes = read(graph, 'nodes');
const claims = read(retired, 'claims');

function consumers(id: string): string[] {
  const ref = 'ASSUMPTIONS.json#' + id;
  const matches = nodes.filter(node => {
    const links = field(node, 'dataBindings');
    return Array.isArray(links) && links.some(link => field(link, 'ref') === 'bedrock:' + ref);
  });
  const rows = claims.filter(claim => field(claim, 'receipt') === ref);
  return [...matches.map(node => graph + '#' + String(field(node, 'id'))),
    ...rows.map(row => retired + '#' + String(field(row, 'id')))].toSorted();
}

test('a falsified assumption lists its actual evidence consumers before it can be resolved', () => {
  for (const row of read('ASSUMPTIONS.json', 'assumptions')) {
    if (field(row, 'status') !== 'FALSIFIED') continue;
    const id = String(field(row, 'id'));
    const bindings = consumers(id);
    assert.ok(bindings.length, id + ' needs an explicit absence review');
    assert.deepEqual(field(row, 'dependents'), bindings, id);
  }
  assert.deepEqual(consumers('A02-DB-REFLINK-extra'), []);
});
