import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';
import { runMutationGate, type MutationPlan, type Mutant } from './index.ts';

const source = 'export const positive = (n: number) => n > 0;';
const killed: Mutant = { id: 'reverse', offset: source.lastIndexOf('>'), from: '>', to: '<' };
const survivor: Mutant = { ...killed, id: 'boundary', to: '>=' };
const suite = [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  "import { positive } from './src/predicate.ts';",
  "test('positive', () => assert.equal(positive(1), true));",
].join('\n');

function plan(directory: string, testSource = suite): MutationPlan {
  return {
    target: 'src/predicate.ts', tests: ['predicate.test.ts'], mutants: [killed],
    files: { 'src/predicate.ts': source, 'predicate.test.ts': testSource },
    cache: { directory, publish: true },
  };
}

test('a surviving boundary mutant fails the whole gate and even the killed sibling stays out of the cache', (t) => {
  const dir = makeTmp(t);
  const weak = { ...plan(dir), mutants: [survivor, killed] };
  const run = runMutationGate(weak);
  assert.equal(run.baseline, 'passed');
  assert.equal(run.ok, false);
  assert.deepEqual(run.results, [{ id: 'boundary', status: 'survived' }, { id: 'reverse', status: 'killed' }]);
  assert.deepEqual(readdirSync(dir), []);
  const strong = plan(dir, suite + "\ntest('zero', () => assert.equal(positive(0), false));");
  const fixed = runMutationGate({ ...strong, mutants: weak.mutants });
  assert.equal(fixed.ok, true);
  assert.notEqual(fixed.key, run.key);
  assert.deepEqual(readdirSync(dir), [fixed.key + '.json']);
});

test('only an exact green ledger is reusable, and neither hits nor competing writers overwrite it', (t) => {
  const dir = makeTmp(t);
  const config = plan(dir);
  const readonly = { ...config, cache: { directory: dir } };
  const first = runMutationGate(readonly);
  assert.equal(first.ok, true);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(runMutationGate(config), first);
  const file = join(dir, first.key + '.json');
  const before = statSync(file);
  assert.deepEqual(runMutationGate(readonly), { ...first, cached: true });
  assert.equal(statSync(file).ino, before.ino);
  const change = runMutationGate({ ...config, mutants: [{ ...killed, to: '>=' }] });
  assert.notEqual(change.key, first.key);
  assert.equal(change.ok, false);
  const weaker = runMutationGate(plan(dir, suite.replace('positive(1)', 'positive(0) === false')));
  assert.notEqual(weaker.key, first.key);
  assert.equal(weaker.ok, false);
  assert.equal(weaker.results[0]?.status, 'survived');
  assert.deepEqual(readdirSync(dir), [first.key + '.json']);

  const other = makeTmp(t);
  const occupied = join(other, first.key + '.json');
  const corrupt = readFileSync(file, 'utf8').replace('killed', 'survived');
  writeFileSync(occupied, corrupt);
  assert.deepEqual(runMutationGate(plan(other)), first);
  assert.equal(readFileSync(occupied, 'utf8'), corrupt);
});

test('a failing baseline or malformed mutant cannot earn a kill', (t) => {
  const dir = makeTmp(t);
  const empty = runMutationGate(plan(dir, 'export {};'));
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.results, []);
  const broken = runMutationGate(plan(dir, suite.replace('positive(1)', 'positive(0)')));
  assert.equal(broken.ok, false);
  assert.equal(broken.baseline, 'assertion');
  assert.deepEqual(broken.results, []);
  const invalid = runMutationGate({ ...plan(dir), mutants: [{ ...killed, to: ')' }] });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.results, [{ id: 'reverse', status: 'error' }]);
  assert.deepEqual(readdirSync(dir), []);
});

test('rejects stale edit positions, unsafe inputs, empty and ambiguous manifests before execution', (t) => {
  const config = plan(makeTmp(t));
  for (const mutants of [[], [killed, killed], [{ ...killed, offset: 0 }], [{ ...killed, to: killed.from }]]) {
    assert.throws(() => runMutationGate({ ...config, mutants }), /mutant|mutation/);
  }
  assert.throws(() => runMutationGate({ ...config, files: { ...config.files, '../escape.ts': '' } }), /Unsafe/);
  assert.throws(() => runMutationGate({ ...config, tests: [] }), /test manifest/);
});
