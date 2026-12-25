import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkToolCatalog, type ToolDef } from './tool-catalog-lint.ts';

const tool = (name: string, more: Partial<ToolDef> = {}): ToolDef => ({
  name,
  description: `Run ${name} and return a summary.`,
  inputSchemaType: 'object',
  p95LatencyMs: 150,
  ...more,
});

test('tool-catalog-lint accepts compact catalogs and deferred large catalogs', () => {
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: [tool('search'), tool('apply')] }), []);
  const twelve = Array.from({ length: 12 }, (_, i) => tool(`t${String(i)}`));
  assert.deepEqual(checkToolCatalog({ deferredLookup: true, tools: twelve }), []);
});

test('tool-catalog-lint catches eager sprawl, duplicates, missing descriptions, bad schemas and slow tools', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => tool(`t${String(i)}`));
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: twelve }).map((f) => f.rule), ['too-many-eager-tools']);

  const bad = [
    tool('dup'),
    tool('dup'),
    tool('empty', { description: '   ' }),
    tool('badSchema', { inputSchemaType: 'string' }),
    tool('slow', { p95LatencyMs: 27_000 }),
  ];
  assert.deepEqual(
    checkToolCatalog({ deferredLookup: false, tools: bad }).map((f) => f.rule),
    ['duplicate-tool', 'missing-description', 'bad-input-schema', 'slow-tool'],
  );
});
