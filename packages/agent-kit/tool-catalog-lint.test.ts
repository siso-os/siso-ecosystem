import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { runToolCatalog } from '../../bin/siso-tool-catalog.ts';
import { checkToolCatalog, type ToolDef } from './tool-catalog-lint.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const tool = (name: string, more: Partial<ToolDef> = {}): ToolDef => ({
  name,
  description: `Run ${name} and return a summary.`,
  inputSchemaType: 'object',
  p95LatencyMs: 150,
  ...more,
});

test('tool-catalog-lint accepts compact catalogs, exact boundaries and deferred large catalogs', () => {
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: [tool('search'), tool('apply')] }), []);
  const ten = Array.from({ length: 10 }, (_, i) => tool(`t${String(i)}`, { p95LatencyMs: 2000 }));
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: ten }), []);
  const noLatency: ToolDef = { name: 'fast', description: 'Run fast.', inputSchemaType: 'object' };
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: [noLatency] }), []);
  const twelve = Array.from({ length: 12 }, (_, i) => tool(`t${String(i)}`));
  assert.deepEqual(checkToolCatalog({ deferredLookup: true, tools: twelve }), []);
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: [tool('a'), tool('b')] }, { maxEagerTools: 2, maxLatencyMs: 150 }), []);
});

test('tool-catalog-lint catches eager sprawl, duplicates, missing descriptions, bad schemas and slow tools with exact fields', () => {
  const eleven = Array.from({ length: 11 }, (_, i) => tool(`t${String(i)}`));
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: eleven }), [{
    rule: 'too-many-eager-tools',
    tool: '*',
    message: '11 tools exposed eagerly (limit 10 without deferredLookup)',
    fix: 'Enable deferredLookup (show names and load schemas on demand) or merge small tools into whole-job tools.',
  }]);
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: [tool('a'), tool('b')] }, { maxEagerTools: 1 }).map((f) => f.message), [
    '2 tools exposed eagerly (limit 1 without deferredLookup)',
  ]);

  const bad = [
    tool('dup'),
    tool(' dup '),
    tool('empty', { description: '   ' }),
    tool('badSchema', { inputSchemaType: 'string' }),
    tool('slow', { p95LatencyMs: 2001 }),
    tool('nanLatency', { p95LatencyMs: Number.NaN }),
  ];
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: bad }), [
    {
      rule: 'duplicate-tool',
      tool: 'dup',
      message: 'duplicate tool name "dup"',
      fix: 'Give every tool a unique name.',
    },
    {
      rule: 'missing-description',
      tool: 'empty',
      message: 'tool "empty" has an empty description',
      fix: 'Describe when to call this tool and what it returns in one clear sentence.',
    },
    {
      rule: 'bad-input-schema',
      tool: 'badSchema',
      message: 'tool "badSchema" inputSchemaType is "string" (expected "object")',
      fix: 'Define a JSON Schema object for the tool input.',
    },
    {
      rule: 'slow-tool',
      tool: 'slow',
      message: 'tool "slow" p95 latency 2001ms exceeds 2000ms',
      fix: 'Speed up the tool or run it asynchronously with a completion notification.',
    },
    {
      rule: 'slow-tool',
      tool: 'nanLatency',
      message: 'tool "nanLatency" p95 latency NaNms exceeds 2000ms',
      fix: 'Speed up the tool or run it asynchronously with a completion notification.',
    },
  ]);
  assert.deepEqual(checkToolCatalog({ deferredLookup: false, tools: [tool('slow', { p95LatencyMs: 500 })] }, { maxLatencyMs: 400 }).map((f) => f.message), [
    'tool "slow" p95 latency 500ms exceeds 400ms',
  ]);
});

test('siso-tool-catalog passes on the real UI Bank MCP tool list and refuses bad tool definitions', () => {
  const real = spawnSync(process.execPath, [resolve(ROOT, 'bin/siso-tool-catalog.ts')], { encoding: 'utf8', cwd: ROOT });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(real.stdout, 'siso-tool-catalog: ok, 4 tools\n');
  assert.equal(real.stderr, '');

  let out = '', err = '';
  const code = runToolCatalog([tool('broken', { description: '' })], { out: (s) => { out += s; }, err: (s) => { err += s; } });
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.equal(err, 'siso-tool-catalog: missing-description (broken): tool "broken" has an empty description. '
    + 'Describe when to call this tool and what it returns in one clear sentence.\n');

  let okOut = '', okErr = '';
  assert.equal(runToolCatalog([tool('ok')], { out: (s) => { okOut += s; }, err: (s) => { okErr += s; } }), 0);
  assert.equal(okOut, 'siso-tool-catalog: ok, 1 tools\n');
  assert.equal(okErr, '');
});
