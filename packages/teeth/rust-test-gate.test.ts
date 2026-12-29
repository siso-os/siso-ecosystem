import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { makeTmp, put, runTs } from '../../test-support/harness.ts';
import { LoopBudget, LoopBudgetError, runRustTestGate, rustTestArgs } from './index.ts';

function crate(t: TestContext, source: string): string {
  const cwd = makeTmp(t, 'rust-gate');
  put(cwd, {
    'Cargo.toml': '[package]\nname = "sample"\nversion = "0.1.0"\nedition = "2021"\n',
    'Cargo.lock': 'version = 3\n\n[[package]]\nname = "sample"\nversion = "0.1.0"\n',
    'src/lib.rs': source,
  });
  return cwd;
}

const ordinary = '#[test] fn ordinary() {}';
const pins = ['ordinary', 'nested::required'];

test('the public command requires pins and reports only a successful run', t => {
  const cwd = crate(t, ordinary);
  const run = (...names: string[]) => runTs('packages/teeth/index.ts', ['rust-test', cwd, ...names]);
  const pass = run('ordinary');
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /Rust gate passed for 1 pinned/);
  assert.match(run().stderr, /Usage/);
  const fail = run(...pins);
  assert.notEqual(fail.status, 0);
  assert.equal(fail.stdout, '');
  assert.match(fail.stderr, /inventory mismatch/);
});

test('a real ignored failure turns a green Cargo suite red', t => {
  assert.deepEqual(rustTestArgs(), ['test', '--workspace', '--locked', '--offline', '--', '--include-ignored']);
  const source = ordinary + '\nmod nested { #[test] #[ignore] fn required() {} }';
  const cwd = crate(t, source);
  assert.deepEqual(runRustTestGate(cwd, pins), ['nested::required', 'ordinary']);
  put(cwd, { 'src/lib.rs': source.replace('required() {}', 'required() { panic!() }') });
  assert.throws(() => runRustTestGate(cwd, pins), /execution failed/);
});

test('deleting, replacing or adding a test breaks the pinned inventory', t => {
  const cwd = crate(t, ordinary);
  assert.throws(() => runRustTestGate(cwd, pins), /inventory mismatch/);
  assert.throws(() => runRustTestGate(cwd, ['replacement']), /inventory mismatch/);
  put(cwd, { 'src/lib.rs': ordinary + '\n#[test] fn added() {}' });
  assert.throws(() => runRustTestGate(cwd, ['ordinary']), /inventory mismatch/);
});

test('empty discovery and duplicate names across targets cannot pass', t => {
  const cwd = crate(t, '');
  assert.throws(() => runRustTestGate(cwd, ['ordinary']), /Invalid test inventory/);
  put(cwd, { 'src/lib.rs': ordinary, 'tests/other.rs': ordinary });
  assert.throws(() => runRustTestGate(cwd, ['ordinary']), /Invalid test inventory/);
});

test('invalid pins and a failed discovery cannot authorize execution', t => {
  const cwd = crate(t, ordinary);
  for (const name of ['', 'a::', '::b', '_', '1test', 'bad-name', 'a:b', 'a b']) {
    assert.throws(() => runRustTestGate(cwd, [name]), /Invalid Rust test identifier/);
  }
  assert.throws(() => runRustTestGate(cwd, []), /Invalid test inventory/);
  assert.throws(() => runRustTestGate(cwd, ['ordinary', 'ordinary']), /Invalid test inventory/);
  put(cwd, { 'Cargo.lock': 'version = 3\n' });
  assert.throws(() => runRustTestGate(cwd, ['ordinary']), /discovery failed/);
});

test('a runaway loop trips on the first excess tick and stays tripped even if caught', () => {
  const budget = new LoopBudget(0);
  let completed = 0;
  assert.throws(() => {
    for (;;) {
      budget.tick();
      completed++;
      assert.ok(completed <= 10_000);
    }
  }, LoopBudgetError);
  assert.equal(completed, 10_000);
  assert.equal(budget.exceeded, true);
  assert.throws(() => budget.tick(), LoopBudgetError);
});

test('each loop entry gets its own safe integer limit scaled from its baseline', () => {
  const budget = new LoopBudget(11);
  assert.equal(budget.limit, 11_000);
  for (let i = 0; i < 11_000; i++) budget.tick();
  assert.equal(budget.exceeded, false);
  assert.throws(() => budget.tick(), LoopBudgetError);
  assert.equal(new LoopBudget(1).exceeded, false);
  for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => new LoopBudget(bad), RangeError);
  }
});
