import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseReceipt } from '../../contract/contract.api.ts';
import { makeTmp, put, runTs } from '../../../test-support/support.ts';

const PROVE = 'packages/truth/bin/siso-prove.ts';
const VERIFIER = 'node --test packages/a/a.test.ts';

// A one-feature repo: the verifier is a real node:test file, M-1 plants a bug the test catches.
const fixture = (d: string, verifier = VERIFIER) => put(d, {
  'feature-map.json': { version: 2, features: [{ id: 'a.one', module: 'a', kind: 'flow', title: 'One', harm: 2, paths: ['packages/a/a.ts'], verifier, planted: ['M-1'] }] },
  'INVARIANTS.json': { invariants: [{ id: 'a.inv', module: 'a', statement: 'a(1) is 2', harm: 2, door: { kind: 'contract', ref: 'fixture' } }] },
  'mutants.json': { mutants: [{ id: 'M-1', invariant: 'a.inv', file: 'packages/a/a.ts', search: 'return x + 1;', replace: 'return x + 2;', test: VERIFIER, tier: 'unit' }] },
  'packages/a/a.ts': 'export const a = (x: number): number => {\n  return x + 1;\n};\n',
  'packages/a/a.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from './a.ts';\ntest('a adds one', () => { assert.equal(a(1), 2); });\n",
});
const prove = (d: string, ...args: string[]) => runTs(PROVE, ['--repo', d, ...args]);
const receiptOf = (d: string) => { const r = parseReceipt(JSON.parse(readFileSync(join(d, '.siso/receipts/features/a.one.json'), 'utf8'))); assert.ok(r.ok); return r.value; };

describe('siso-prove: the one prover', () => {
  test('GREEN: prove runs the verifier twice, kills the planted mutant, writes one receipt; --check then passes', (t) => {
    const d = makeTmp(t); fixture(d);
    const r = prove(d);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}a\.one/);
    const rec = receiptOf(d);
    assert.equal(rec.runs.length, 2);
    assert.deepEqual(rec.planted, { mutants: ['M-1'], killed: ['M-1'] });
    assert.ok(Number.isSafeInteger(rec.ms) && (rec.ms ?? 0) > 0, 'the receipt records what its proof cost (the CI shard weight)');
    const c = prove(d, '--check');
    assert.equal(c.status, 0, c.stdout + c.stderr);
    const verifier = join(d, 'packages/a/a.test.ts');
    writeFileSync(verifier, readFileSync(verifier, 'utf8').replace('a adds one', 'updated assertion name'));
    assert.equal(prove(d, '--check').status, 1, 'a verifier-only edit invalidates the receipt');
  });
  test('RED: --check with no receipt fails and runs no verifier', (t) => {
    const d = makeTmp(t); fixture(d, `${VERIFIER} && touch ran.marker`);
    const c = prove(d, '--check');
    assert.equal(c.status, 1);
    assert.match(c.stdout, /UNPROVEN a\.one: no receipt/);
    assert.equal(existsSync(join(d, 'ran.marker')) || existsSync(join(d, '.siso/receipts/features')), false);
  });
  test('RED: editing an input makes the receipt stale until it is proven again', (t) => {
    const d = makeTmp(t); fixture(d);
    assert.equal(prove(d).status, 0);
    writeFileSync(join(d, 'packages/a/a.ts'), 'export const a = (x: number): number => {\n  // edited\n  return x + 1;\n};\n');
    const c = prove(d, '--check');
    assert.equal(c.status, 1);
    assert.match(c.stdout, /stale/);
    assert.equal(prove(d).status, 0);
    assert.equal(prove(d, '--check').status, 0);
  });
  test('--changed proves what differs from the base: a file, a map row or a planted mutant, committed or not; --plan sizes the matrix', (t) => {
    const d = makeTmp(t); twoFeatures(d);
    const git = (...a: string[]): void => {
      const as = ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false'];
      const r = spawnSync('git', ['-C', d, ...as, ...a], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'base'); git('switch', '-qc', 'work');
    const plan = (): string => prove(d, '--changed', 'main', '--plan').stdout.trim();
    const listed = (): string[] => [...prove(d, '--changed', 'main', '--check').stdout.matchAll(/PROVEN +(\S+):/g)].map((m) => m[1] ?? '');
    assert.deepEqual([plan(), listed()], ['shards=[]', []], 'nothing changed: nothing to prove, and no runner for it');
    const none = prove(d, '--changed', 'main');
    assert.deepEqual([none.status, none.stdout], [0, '']);

    put(d, { 'packages/a/a.ts': 'export const a = (x: number): number => {\n  // edited\n  return x + 1;\n};\n' });
    assert.deepEqual([plan(), listed()], ['shards=["1/1"]', ['a.one']], 'an edit not committed yet counts');
    git('commit', '-qam', 'edit a');
    put(d, { 'packages/b/new.ts': 'export const c = 1;\n' });
    assert.deepEqual(listed(), ['a.one', 'b.two'], 'so does a file git does not know yet');
    rmSync(join(d, 'packages/b/new.ts'));
    const one = prove(d, '--changed', 'main');
    assert.equal(one.status, 0, one.stdout + one.stderr);
    assert.match(one.stdout, /^PROVEN {3}a\.one/);
    assert.equal(existsSync(join(d, '.siso/receipts/features/b.two.json')), false, 'the other feature never ran');

    git('switch', '-q', 'main'); git('switch', '-qc', 'registry');
    const edit = (file: string, from: string, to: string): void => {
      writeFileSync(join(d, file), readFileSync(join(d, file), 'utf8').replace(from, to));
    };
    edit('mutants.json', 'return x * 3;', 'return x * 4;');
    assert.deepEqual(listed(), ['b.two'], 'its planted mutant changed');
    edit('feature-map.json', '"title":"One"', '"title":"First"');
    assert.deepEqual(listed(), ['a.one', 'b.two'], 'its own row changed');
    rmSync(join(d, 'packages/b/b.ts')); edit('mutants.json', 'return x * 4;', 'return x * 3;');
    assert.deepEqual(listed(), ['a.one', 'b.two'], 'a deleted file counts');
  });
  test('--changed says when git cannot answer: never "nothing changed"', (t) => {
    const d = makeTmp(t); fixture(d);
    const r = prove(d, '--changed', 'main', '--plan');
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /--changed main: no common commit with HEAD/);
  });
  test('RED: a red verifier is not proven and its receipt says so', (t) => {
    const d = makeTmp(t); fixture(d);
    writeFileSync(join(d, 'packages/a/a.ts'), 'export const a = (x: number): number => {\n  return x + 5;\n};\n');
    const r = prove(d, '--only', 'a.one');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /UNPROVEN a\.one: verifier not a clean GREEN/);
    assert.match(r.stdout, /\n {4}run 1: exit 1\n {4}not ok 1 - a adds one\n {4}error: /, 'the log names the failing test');
    assert.ok(receiptOf(d).runs.every((x) => !x.harnessOk));
  });
  test('RED: a surviving planted mutant is not proven', (t) => {
    const d = makeTmp(t); fixture(d);
    writeFileSync(join(d, 'packages/a/a.test.ts'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from './a.ts';\ntest('a returns a number', () => { assert.equal(typeof a(1), 'number'); });\n");
    const r = prove(d);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /planted mutants not killed: M-1/);
    assert.match(r.stdout, /\n {4}M-1 SURVIVED: /, 'the log says how the mutant lived');
  });
  test('a mutant planted per test family counts when the verifier runs its killing test, never when it does not', (t) => {
    const b = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('b', () => { assert.ok(true); });\n";
    const d = makeTmp(t); fixture(d, 'node --test packages/a/a.test.ts packages/a/b.test.ts');
    writeFileSync(join(d, 'packages/a/b.test.ts'), b);
    const r = prove(d);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(receiptOf(d).planted, { mutants: ['M-1'], killed: ['M-1'] });
    const other = makeTmp(t); fixture(other, 'node --test packages/a/b.test.ts');
    writeFileSync(join(other, 'packages/a/b.test.ts'), b);
    assert.match(prove(other).stdout, /planted mutants not killed: M-1/, 'a killing test the verifier never runs proves nothing');
  });
  // Two features: b.two plants M-2, which its verifier kills; `after` runs once that verifier passes (an edit to a.one's
  // input, say).
  const twoFeatures = (d: string, after = '') => {
    fixture(d);
    const verifier = `node --test packages/b/b.test.ts${after}`;
    const map = JSON.parse(readFileSync(join(d, 'feature-map.json'), 'utf8'));
    map.features.push({ id: 'b.two', module: 'b', kind: 'flow', title: 'Two', harm: 2, paths: ['packages/b/*.ts'], verifier, planted: ['M-2'] });
    writeFileSync(join(d, 'feature-map.json'), JSON.stringify(map));
    const mutants = JSON.parse(readFileSync(join(d, 'mutants.json'), 'utf8'));
    mutants.mutants.push({
      id: 'M-2', invariant: 'a.inv', file: 'packages/b/b.ts', search: 'return x * 2;', replace: 'return x * 3;', test: verifier, tier: 'unit',
    });
    writeFileSync(join(d, 'mutants.json'), JSON.stringify(mutants));
    put(d, {
      'packages/b/b.ts': 'export const b = (x: number): number => {\n  return x * 2;\n};\n',
      'packages/b/b.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from './b.ts';\n"
        + "test('b doubles', () => { assert.equal(b(2), 4); });\n",
    });
  };
  test('--shard i/n proves its share, balanced on each proof\'s known cost, so the n shards of a CI matrix prove each feature once', (t) => {
    const d = makeTmp(t); twoFeatures(d);
    const one = prove(d, '--shard', '1/2');
    assert.equal(one.status, 0, one.stdout + one.stderr);
    assert.match(one.stdout, /PROVEN {3}a\.one/);
    assert.doesNotMatch(one.stdout, /b\.two/);
    assert.equal(existsSync(join(d, '.siso/receipts/features/b.two.json')), false, 'shard 1/2 leaves b.two to shard 2/2');
    const two = prove(d, '--shard', '2/2');
    assert.equal(two.status, 0, two.stdout + two.stderr);
    assert.match(two.stdout, /PROVEN {3}b\.two/);
    assert.doesNotMatch(two.stdout, /a\.one/);
    assert.equal(prove(d, '--check').status, 0, 'the two shards together leave every feature proven');
    // The committed costs weigh the shards: the costlier proof goes first, to shard 1/2.
    put(d, { 'packages/truth/proof-costs.json': { 'a.one': 1, 'b.two': 9000 } });
    const heavy = prove(d, '--check', '--shard', '1/2');
    assert.equal(heavy.status, 0, heavy.stdout + heavy.stderr);
    assert.match(heavy.stdout, /PROVEN {3}b\.two/);
    assert.doesNotMatch(heavy.stdout, /a\.one/);
    const bads = [['--shard', '3/2'], ['--shard', '0/2'], ['--shard', 'half'], ['--shard', '1/2', '--only', 'a.one'], ['--jobs', '0'],
      ['--check', '--verify-live'], ['--plan', '--check'], ['--plan', '--shard', '1/2'], ['--only', 'a.one', '--changed', 'main']];
    for (const bad of bads) {
      assert.equal(prove(d, ...bad).status, 2, bad.join(' '));
    }
  });
  test('--jobs 2 proves features side by side, each with its own receipt', (t) => {
    const d = makeTmp(t); twoFeatures(d);
    const r = prove(d, '--jobs', '2', '--verify-live');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}a\.one/);
    assert.match(r.stdout, /PROVEN {3}b\.two/);
    assert.deepEqual(receiptOf(d).planted, { mutants: ['M-1'], killed: ['M-1'] });
  });
  test('receipts land after the last run, so no verifier sees the tree change under it (tools.kb at --jobs 2)', (t) => {
    const d = makeTmp(t); twoFeatures(d, " && node -e \"process.exit(require('fs').existsSync('.siso/receipts/features/a.one.json') ? 1 : 0)\"");
    const r = prove(d, '--verify-live');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}b\.two/, 'a.one was proven first, yet its receipt was not on disk while b.two ran');
    assert.deepEqual(receiptOf(d).planted, { mutants: ['M-1'], killed: ['M-1'] });
  });
  test('RED: --verify-live re-checks every receipt after the last run, so a verifier that edits another feature\'s input is caught', (t) => {
    const d = makeTmp(t); twoFeatures(d, " && node -e \"require('fs').appendFileSync('packages/a/a.ts', '// edited\\n')\"");
    const r = prove(d, '--verify-live');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}a\.one/, 'a.one was proven before b.two ran');
    assert.match(r.stdout, /UNPROVEN a\.one: .*re-checked after every run/);
  });
  test('usage: an unknown flag, an unknown --only and a missing feature map exit 2', (t) => {
    const d = makeTmp(t); fixture(d);
    assert.equal(prove(d, '--nope').status, 2);
    assert.equal(prove(d, '--only', 'x.y').status, 2);
    assert.equal(prove(makeTmp(t), '--check').status, 2);
  });
  test('the old labs-gen prover and the old name are gone', () => {
    for (const gone of ['packages/labs-gen/bin/siso-prove.ts', 'packages/labs-gen/src/prove.ts', 'packages/truth/bin/siso-prove-features.ts']) assert.equal(existsSync(new URL(`../../../${gone}`, import.meta.url)), false, gone);
  });
});
