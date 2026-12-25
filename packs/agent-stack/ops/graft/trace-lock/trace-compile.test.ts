import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { compileTrace } from './compiler.ts';
import { mineDefUse, type Args, type TraceStep, type Value } from './def-use.ts';

const read = (step: number, tool: string, args: Args, output: Value): TraceStep =>
  ({ step, tool, args, output, sideEffect: 'none' });
const lookup = read(2, 'lookup', { name: 'initial' }, { rows: [{ id: 'item-92', ignored: 'omit-this' }] });
const write: TraceStep = { ...read(4, 'store', { id: 'item-92' }, 'saved'), sideEffect: 'irreversible' };
const history = { required: ['yes', 'no'], observed: ['no', 'yes'] };
const workflow: TraceStep[] = [
  { ...read(0, 'lookup', lookup.args, lookup.output), failed: true },
  read(1, 'ls', {}, 'unused'),
  lookup,
  read(3, 'grep', {}, 'dead'),
  read(4, 'fetch', { path: '/api/item-92/data', nested: [{ id: 'item-92' }], limit: 9 }, { value: 'next-value' }),
  read(5, 'format', { result: 'next-value' }, 'done'),
];

test('backward slice drops failed retries and dead reads, retaining precise paths and provenance', () => {
  const graph = mineDefUse(workflow, { query: 'initial' });
  assert.deepEqual(graph.nodes.map(n => [n.step, n.tool]), [[2, 'lookup'], [4, 'fetch'], [5, 'format']]);
  assert.deepEqual(graph.edges, [
    { producer: 2, outputPath: ['rows', 0, 'id'], consumer: 4, argPath: ['nested', 0, 'id'], value: 'item-92' },
    { producer: 2, outputPath: ['rows', 0, 'id'], consumer: 4, argPath: ['path'], value: '/api/item-92/data' },
    { producer: 4, outputPath: ['value'], consumer: 5, argPath: ['result'], value: 'next-value' },
  ]);
  assert.deepEqual(graph.nodes[0]?.args, [
    { path: ['name'], binding: { kind: 'user_input', source: { producer: null, path: ['query'] } } },
  ]);
  assert.deepEqual(graph.nodes[1]?.args.map(a => a.binding), [
    { kind: 'constant', value: 9 },
    { kind: 'copied_output', source: { producer: 2, path: ['rows', 0, 'id'] } },
    { kind: 'transform', source: { producer: 2, path: ['rows', 0, 'id'] }, prefix: '/api/', suffix: '/data' },
  ]);
  assert.throws(() => mineDefUse([lookup, lookup]), /increase/);
  assert.throws(() => mineDefUse([write, lookup]), /increase/);
  assert.throws(() => mineDefUse([{ ...lookup, step: 1.1 }]), /increase/);
});

test('multiple producers, duplicate fields and repeated substitutions never guess a hard edge', () => {
  const use = read(7, 'choose', { key: 'item-92' }, 'result');
  for (const trace of [
    [lookup, read(3, 'other', {}, 'item-92'), use],
    [read(1, 'pair', {}, ['item-92', 'item-92']), use],
    [lookup, read(7, 'choose', { key: 'item-92/item-92' }, 'result')],
  ]) {
    const result = compileTrace(trace);
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.ir.map(n => n.op), ['DECIDE']);
    assert.equal(result.ir[0]?.args[0]?.binding.kind, 'residual_llm');
    assert.equal(result.ok, false);
    assert.equal('source' in result, false);
  }
  const collision = compileTrace([lookup, use], { inputs: { key: 'item-92' } });
  assert.equal(collision.ok, false);
  assert.deepEqual(collision.edges, []);
  const generated = compileTrace([{ ...lookup, operation: 'GENERATE' }, use]);
  assert.deepEqual(generated.ir.map(n => n.op), ['GENERATE', 'EXECUTE']);
  assert.equal(generated.ok, false);
  assert.equal(compileTrace([]).ok, false);
});

test('irreversible coverage is mandatory even for a dead output, a failed attempt or a second write', () => {
  const tail = read(8, 'report', {}, null);
  for (const coverage of [{}, { 4: { required: [], observed: [] } }, { 4: { ...history, observed: ['yes', 'yes'] } },
    { 4: { required: [''], observed: [''] } }, { 5: history }]) {
    const result = compileTrace([lookup, write, tail], { coverage });
    assert.ok(!result.ok);
    assert.deepEqual([result.reason, result.steps], ['INCOMPLETE_COVERAGE', [4]]);
    assert.equal('source' in result || 'seal' in result, false);
  }
  const options = { coverage: { 4: history } };
  const two = compileTrace([lookup, write, { ...write, step: 6 }], options);
  assert.ok(!two.ok);
  assert.deepEqual(two.steps, [6]);
  const uncertain = compileTrace([{ ...write, failed: true }], options);
  assert.ok(!uncertain.ok);
  assert.equal(uncertain.reason, 'REQUIRES_DECISION');
  const allowed = compileTrace([lookup, write, tail], options);
  assert.ok(allowed.ok);
  assert.deepEqual(allowed.ir.map(n => n.step), [2, 4, 8]);
  assert.ok(compileTrace([{ ...write, sideEffect: 'reversible' }, tail]).ok);
});

type Tool = (args: Args) => Value | Promise<Value>;
type Runner = (tools: Record<string, Tool>, inputs?: Args) => Promise<Value>;
async function load(source: string): Promise<Runner> {
  const module: { default: Runner } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  return module.default;
}

test('sealed ES module uses fresh runtime values, nested arrays and async results without a model', async () => {
  const options = { inputs: { query: 'initial' } };
  const result = compileTrace(workflow, options);
  assert.ok(result.ok);
  assert.equal(result.seal, createHash('sha256').update(result.source).digest('hex'));
  assert.deepEqual(compileTrace(workflow, options), result);
  assert.doesNotMatch(result.source, /item-92|initial|omit-this|next-value/);
  const run = await load(result.source);
  const calls: string[] = [];
  const tools: Record<string, Tool> = {
    lookup: async args => {
      calls.push('lookup');
      const name = args['name'];
      assert.ok(typeof name === 'string');
      return { rows: [{ id: name + '-live' }] };
    },
    fetch: args => {
      calls.push('fetch');
      assert.equal(JSON.stringify(args), '{"limit":9,"nested":[{"id":"new-live"}],"path":"/api/new-live/data"}');
      return { value: 'fresh' };
    },
    format: args => {
      calls.push('format');
      const value = args['result'];
      assert.ok(typeof value === 'string');
      return value.toUpperCase();
    },
  };
  assert.equal(await run(tools, { query: 'new' }), 'FRESH');
  assert.deepEqual(calls, ['lookup', 'fetch', 'format']);
  await assert.rejects(run(tools), /missing binding query/);
  await assert.rejects(run({ ...tools, lookup: () => null }, { query: 'new' }), /missing binding rows/);
  await assert.rejects(run({}, { query: 'new' }), /missing binding lookup/);
});

test('keys and quoted values stay data, including inherited names and empty containers', async () => {
  const literal = '"quoted"\n`value`';
  const args = { ['__proto__']: literal, list: [], empty: {}, nil: null, enabled: false, count: 0 };
  const result = compileTrace([read(0, 'toString', args, null)]);
  assert.ok(result.ok);
  const run = await load(result.source);
  await assert.rejects(run({}), /missing binding toString/);
  assert.equal(await run({ toString: (data: Args) => {
    assert.equal(Object.getPrototypeOf(data), null);
    assert.deepEqual({ ...data }, args);
    return 'done';
  } }), 'done');
});

test('dead chains leave no nodes or dependencies, even when their reads depend on one another', () => {
  const graph = mineDefUse([lookup, read(3, 'discard', { id: 'item-92' }, 'unused'), read(4, 'result', {}, 4)]);
  assert.deepEqual(graph.nodes.map(n => n.step), [4]);
  assert.deepEqual(graph.edges, []);
});
