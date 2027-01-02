import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReceipt } from '../../contract/contract.api.ts';
import { tapOf } from '../../../test-support/node-tap.ts';
import type { Told } from '../../../test-support/node-tap.ts';
import { makeTmp, put, runTs } from '../../../test-support/support.ts';
import { prove as proveIn } from '../lib/prove.ts';
import { pinTap } from '../lib/harness.ts';
import type { runCmd } from '../lib/run.ts';
import { treeSha } from '../lib/tree.ts';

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
/** The whole command, with a real node, a real mutation run and nothing told. */
const real = (d: string, ...args: string[]) => runTs(PROVE, ['--repo', d, ...args]);

/** Would this test file pass? What the toy tests check, told instead of run; `file` reads one of the repo's files. */
const passes = (test: string, file: (p: string) => string): boolean =>
  file(test).includes('typeof') || (test === 'packages/a/a.test.ts' ? file('packages/a/a.ts').includes('return x + 1;')
    : test !== 'packages/b/b.test.ts' || file('packages/b/b.ts').includes('return x * 2;'));
const testsIn = (cmd: string): string[] => cmd.match(/[\w./-]+\.test\.ts/g) ?? [];
/** The prover in this process. Its programs answer with what node and siso-ach-mutate would print; `after` is what a verifier does once its
 *  tests have passed (`&& after` in its command), and gives its exit code; `ledger` is what the mutation run prints in place of its ledger, `clean` what it
 *  says of its clean runs in place of the truth. */
type Instead = { readonly ledger: string } | { readonly clean: Readonly<Record<string, unknown>>; readonly renamed?: readonly unknown[] };
async function prove(d: string, ...args: (string | (() => number) | Instead)[]) {
  const after = args.find((x) => typeof x === 'function'), instead = args.find((x) => typeof x === 'object' && 'ledger' in x);
  const { clean, renamed } = args.find((x) => typeof x === 'object' && 'clean' in x) ?? {};
  const cmds: string[] = [], lines: string[] = [], warned: string[] = [];
  const read = (p: string): string => readFileSync(join(d, p), 'utf8');
  const run: typeof runCmd = async (cmd) => {
    cmds.push(cmd);
    await new Promise<void>((done) => { setTimeout(done, 1); }); // a proof takes time, and others go on beside it
    const say = (out: string, status: number) => ({ status, signal: null, timedOut: false, error: null, out, durationMs: 1 });
    const tests = (c: string): Told[] => testsIn(c).map((p) => ({ name: /test\('([^']+)'/.exec(read(p))?.[1] ?? p, how: passes(p, read) ? 'pass' : 'fail' }));
    const only = /siso-ach-mutate\.ts" --repo \. .* --only (\S+) --out - --json(?: --also-clean '[^']+')*$/.exec(cmd)?.[1];
    if (only === undefined) {
      assert.match(cmd, /^node --test --test-reporter=tap /);
      const green = tests(cmd).every((x) => x.how === 'pass');
      return say(tapOf(tests(cmd)), green && cmd.endsWith('&& after') ? after?.() ?? 0 : green ? 0 : 1);
    }
    if (instead !== undefined) return say(instead.ledger, 3);
    const all = (JSON.parse(read('mutants.json')) as { mutants: { id: string; file: string; search: string; replace: string; test: string }[] }).mutants;
    const mutants = only.split(',').map((id) => {
      const m = all.find((x) => x.id === id), planted = (p: string): string => (p === m?.file ? read(p).replace(m.search, m.replace) : read(p));
      const caught = m !== undefined && !testsIn(m.test).every((p) => passes(p, planted));
      return { id, status: caught ? 'KILLED' : 'SURVIVED', reason: 'told', durationMs: 3, tail: 'the last lines of its run' };
    });
    const K = mutants.filter((m) => m.status === 'KILLED').map((m) => m.id);
    const also = [...cmd.matchAll(/ --also-clean '([^']+)'/g)].map((x) => pinTap(x[1] ?? ''));
    const runs = [...new Set([...only.split(',').map((id) => pinTap(all.find((x) => x.id === id)?.test ?? '')), ...also])].map((c) => {
      const green = tests(c).every((x) => x.how === 'pass');
      return { test: c, exit: green ? 0 : 1, harnessOk: green, tests: testsIn(c).length, durationMs: 1 };
    });
    const ledger = { K, mutants, clean: { tree: treeSha(d), node: process.version, runs, ...clean }, renamed };
    return say(`text before the ledger\n${JSON.stringify(ledger)}\n`, K.length === mutants.length ? 0 : 1);
  };
  const io = { run, say: (l: string) => { lines.push(l); }, warn: (l: string) => { warned.push(l); } };
  const status = await proveIn(['--repo', d, ...args.filter((x) => typeof x === 'string')], io);
  return { status, stdout: lines.map((l) => `${l}\n`).join(''), stderr: warned.join('\n'), cmds };
}
const receiptOf = (d: string) => { const r = parseReceipt(JSON.parse(readFileSync(join(d, '.siso/receipts/features/a.one.json'), 'utf8'))); assert.ok(r.ok); return r.value; };

describe('siso-prove: the one prover', () => {
  for (const [what, plant, why] of [
    ['skips a describe', "import { describe } from 'node:test';\ndescribe('s', { skip: 'planted' }, () => {});\n",
      'node:test left out s # SKIP planted: not a clean GREEN'],
    ['ends itself early', "test('b', () => { process.exit(0); });\ntest('hidden', () => { assert.equal(1, 2); });\n",
      'packages/a/a.test.ts ended before all its tests were done, or has none: exit 0 is no GREEN'],
  ] as const) test(`a verifier whose file ${what} is UNPROVEN, though node calls it green`, (t) => {
    const d = makeTmp(t); fixture(d);
    appendFileSync(join(d, 'packages/a/a.test.ts'), plant);
    const r = real(d);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(r.stdout.startsWith(`UNPROVEN a.one: verifier not a clean GREEN twice\n    run 1: exit 0, ${why}\n`), r.stdout);
  });
  test('GREEN: prove runs the verifier twice, kills the planted mutant, writes one receipt; --check then passes', async (t) => {
    const d = makeTmp(t); fixture(d);
    const from = performance.now(), r = await prove(d), whole = performance.now() - from;
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}a\.one/);
    const rec = receiptOf(d);
    assert.equal(rec.runs.length, 2);
    assert.deepEqual(rec.planted, { mutants: ['M-1'], killed: ['M-1'] });
    assert.ok(Number.isSafeInteger(rec.ms) && (rec.ms ?? 0) > 0 && (rec.ms ?? 0) <= whole + 1, 'the receipt records what its proof cost (the CI shard weight)');
    const c = await prove(d, '--check');
    assert.equal(c.status, 0, c.stdout + c.stderr);
    const verifier = join(d, 'packages/a/a.test.ts');
    writeFileSync(verifier, readFileSync(verifier, 'utf8').replace('a adds one', 'updated assertion name'));
    assert.equal((await prove(d, '--check')).status, 1, 'a verifier-only edit invalidates the receipt');
  });
  test('the whole command, nothing told: unproven is exit 1, a real proof is exit 0, and its receipt holds', async (t) => {
    // No mistake names this command, so its second run is one the prover asks the mutation run for; nothing runs again.
    const d = makeTmp(t); fixture(d, `${VERIFIER} packages/a/b.test.ts`);
    put(d, { 'packages/a/b.test.ts': "import { test } from 'node:test';\ntest('b', () => {});\n" });
    assert.equal(real(d, '--check').status, 1);
    const r = real(d);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, 'PROVEN   a.one: green twice, planted red killed, inputs hash current\n');
    const { runs, planted } = receiptOf(d);
    assert.deepEqual([runs, planted], [[1, 2].map(() => ({ exit: 0, harnessOk: true, tests: 2 })), { mutants: ['M-1'], killed: ['M-1'] }]);
    assert.equal((await prove(d, '--check')).status, 0);
  });
  const verifierRuns = (cmds: readonly string[]): number => cmds.filter((c) => c.startsWith('node --test')).length;
  test('the mutation run\'s clean run is the second one only on the same tree, node and command', async (t) => {
    const d = makeTmp(t); fixture(d);
    const one = await prove(d);
    assert.deepEqual([one.status, verifierRuns(one.cmds)], [0, 1]);
    assert.equal(receiptOf(d).runs.length, 2);
    const other = { test: 'node --test other.test.ts', exit: 0, harnessOk: true, tests: 1 };
    assert.equal(receiptOf(d).ms, 5, 'both clean runs and the planted mistake: 1 + 1 + 3');
    const tree = 'the tree changed during the proofs', command = 'it did not run that command';
    const cases = [[{ tree: 'another' }, tree], [{ tree: null }, tree], [{ node: 'v1.0.0' }, 'another node'], [{ runs: [] }, command],
      [{ runs: [other] }, command]] as const;
    for (const [clean, why] of cases) {
      const r = await prove(d, { clean });
      assert.deepEqual([r.status, verifierRuns(r.cmds)], [0, 2], JSON.stringify(clean));
      assert.ok(r.stdout.startsWith(`1 of 1 commands ran again, the mutation run's clean run does not count: ${why}\n`), r.stdout);
    }
  });
  test('the longest verifier starts first, and the mutation run makes each one\'s second run, also when no mistake names its command', async (t) => {
    const d = makeTmp(t); fixture(d, 'node --test packages/a/a.test.ts packages/a/b.test.ts');
    const map = JSON.parse(readFileSync(join(d, 'feature-map.json'), 'utf8')) as { features: { id: string }[] };
    const long = 'node --test packages/a/long.test.ts';
    put(d, { 'feature-map.json': { ...map, features: [...map.features, { ...map.features[0], id: 'a.two', verifier: long, planted: ['M-2'] }] },
      'mutants.json': { mutants: [...(JSON.parse(readFileSync(join(d, 'mutants.json'), 'utf8')) as { mutants: { id: string }[] }).mutants,
        { id: 'M-2', invariant: 'a.inv', file: 'packages/a/a.ts', search: 'return x + 1;', replace: 'return x + 2;', test: long, tier: 'unit' }] },
      'packages/a/b.test.ts': "test('b', () => {});\n", 'packages/a/long.test.ts': "test('long', () => {});\n",
      'packages/testloop/test-costs.json': { 'packages/a/long.test.ts': 9000, 'packages/a/a.test.ts': 10, 'packages/a/b.test.ts': 10 } });
    const r = await prove(d);
    assert.deepEqual([r.cmds.length, r.cmds[0], receiptOf(d).runs.length], [4, pinTap(long), 2], 'three test files and one mutation run');
    assert.match(r.stdout, /PROVEN {3}a\.one/);
  });
  test('a named test that no longer catches its mistake is said, with the command that writes the new name, and nothing goes red', async (t) => {
    const d = makeTmp(t); fixture(d);
    const r = await prove(d, { clean: {}, renamed: [{ id: 'M-1', by: 'a adds one' }] });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /ran their whole command: M-1 \(now: a adds one\)\n {2}to write/);
    assert.match(r.stdout, /: npm run name-killers -- --only M-1\nPROVEN {3}a\.one/);
  });
  test('a commit checks the names it may have broken; --check-names says how far back, or all', async (t) => {
    const d = makeTmp(t); fixture(d);
    const asked = async (...args: string[]) => (await prove(d, ...args)).cmds.map((c) => / --check-names (\S+) /.exec(c)?.[1]).find((x) => x !== undefined);
    assert.deepEqual([await asked(), await asked('--check-names', 'all'), await asked('--check-names', '0f3e7f7d')], ['HEAD^', 'all', '0f3e7f7d']);
    for (const bad of ['--all', 'a; b', '$(x)']) assert.equal((await prove(d, `--check-names=${bad}`)).status, 2, bad);
  });
  test('RED: green once and red once is unproven and not run again until green; a run that skipped a test is not green', async (t) => {
    const d = makeTmp(t); fixture(d);
    const test = pinTap(VERIFIER);
    const red = { test, exit: 1, harnessOk: false, tests: 1, tail: 'not ok 1 - a adds one' }, skipped = { ...red, exit: 0, tail: '1 skipped' };
    for (const run of [red, skipped, { test }]) {
      const r = await prove(d, { clean: { runs: [run] } });
      assert.deepEqual([r.status, verifierRuns(r.cmds)], [1, 1], r.stdout);
      assert.match(r.stdout, /UNPROVEN a\.one: verifier not a clean GREEN twice\n {4}run 2: /);
    }
  });
  test('a verifier that writes into the repo gets no clean run from a copy: it runs again on the tree it left', async (t) => {
    const d = makeTmp(t); fixture(d, `${VERIFIER} && after`);
    const mutants = JSON.parse(readFileSync(join(d, 'mutants.json'), 'utf8')) as { mutants: { test: string }[] };
    for (const m of mutants.mutants) m.test = `${VERIFIER} && after`;
    put(d, { 'mutants.json': mutants });
    const r = await prove(d, () => { appendFileSync(join(d, 'left-behind.txt'), 'x'); return 0; });
    assert.deepEqual([r.status, verifierRuns(r.cmds)], [0, 2], r.stdout);
  });
  test('RED: --check with no receipt fails and runs no verifier', async (t) => {
    const d = makeTmp(t); fixture(d, `${VERIFIER} && touch ran.marker`);
    const c = await prove(d, '--check');
    assert.equal(c.status, 1);
    assert.match(c.stdout, /UNPROVEN a\.one: no receipt/);
    assert.equal(existsSync(join(d, 'ran.marker')) || existsSync(join(d, '.siso/receipts/features')), false);
  });
  test('RED: editing an input makes the receipt stale until it is proven again', async (t) => {
    const d = makeTmp(t); fixture(d);
    assert.equal((await prove(d)).status, 0);
    writeFileSync(join(d, 'packages/a/a.ts'), 'export const a = (x: number): number => {\n  // edited\n  return x + 1;\n};\n');
    const c = await prove(d, '--check');
    assert.equal(c.status, 1);
    assert.match(c.stdout, /stale/);
    assert.equal((await prove(d)).status, 0);
    assert.equal((await prove(d, '--check')).status, 0);
  });
  test('RED: a red verifier is not proven and its receipt says so', async (t) => {
    const d = makeTmp(t); fixture(d);
    writeFileSync(join(d, 'packages/a/a.ts'), 'export const a = (x: number): number => {\n  return x + 5;\n};\n');
    const r = await prove(d, '--only', 'a.one');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /UNPROVEN a\.one: verifier not a clean GREEN/);
    assert.match(r.stdout, /\n {4}run 1: exit 1\n {4}not ok 1 - a adds one\n {4}error: /, 'the log names the failing test');
    assert.ok(receiptOf(d).runs.every((x) => !x.harnessOk));
  });
  test('RED: a surviving planted mutant is not proven', async (t) => {
    const d = makeTmp(t); fixture(d);
    writeFileSync(join(d, 'packages/a/a.test.ts'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from './a.ts';\ntest('a returns a number', () => { assert.equal(typeof a(1), 'number'); });\n");
    const r = await prove(d);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /planted mutants not killed: M-1/);
    assert.match(r.stdout, /\n {4}M-1 SURVIVED: .*\n {4}the last lines of its run\n/, 'the log says how the mutant lived');
  });
  test('RED: a mutation run without a ledger, and a list of mistakes without any, prove nothing', async (t) => {
    const d = makeTmp(t); fixture(d);
    const none = "1 of 1 commands ran again, the mutation run's clean run does not count: there is none\n";
    for (const ledger of ['it crashed', '{}', '{ "K": 1, "mutants": 2 }', '{ not JSON }']) {
      const r = await prove(d, { ledger });
      assert.equal(r.status, 1, ledger);
      assert.equal(r.stdout, `${none}UNPROVEN a.one: planted mutants not killed: M-1\n    mutants: exit 3\n    ${ledger}\n`);
    }
    for (const list of ['{}', '[]', 'not JSON']) {
      put(d, { 'mutants.json': list });
      const r = await prove(d);
      assert.deepEqual([r.status, r.cmds.length], [1, 2], 'no mistake to plant, so no clean run beside it: the verifier runs twice');
    }
  });
  test('a mutant planted per test family counts when the verifier runs its killing test, never when it does not', async (t) => {
    const b = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('b', () => { assert.ok(true); });\n";
    const d = makeTmp(t); fixture(d, 'node --test packages/a/a.test.ts packages/a/b.test.ts');
    writeFileSync(join(d, 'packages/a/b.test.ts'), b);
    const r = await prove(d);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(receiptOf(d).planted, { mutants: ['M-1'], killed: ['M-1'] });
    const other = makeTmp(t); fixture(other, 'node --test packages/a/b.test.ts');
    writeFileSync(join(other, 'packages/a/b.test.ts'), b);
    const never = await prove(other);
    assert.match(never.stdout, /planted mutants not killed: M-1/, 'a killing test the verifier never runs proves nothing');
    assert.match(never.stdout, /^ {4}M-1 was not planted: this verifier does not run its test, node --test packages\/a\/a\.test\.ts$/m);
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
  test('features prove together: one mutation run plants for all, and a shared verifier runs once', async (t) => {
    const d = makeTmp(t); twoFeatures(d);
    const map = JSON.parse(readFileSync(join(d, 'feature-map.json'), 'utf8')) as { features: Record<string, unknown>[] };
    map.features.push({ ...map.features[0], id: 'a.same' });
    put(d, { 'feature-map.json': map });
    const r = await prove(d, '--jobs', '2');
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual([r.cmds.length, verifierRuns(r.cmds)], [3, 2]);
    assert.match(r.cmds.at(-1) ?? '', / --only M-1,M-2 /);
  });
  test('--shard i/n proves its share, balanced on each proof\'s known cost, so the n shards of a CI matrix prove each feature once', async (t) => {
    const d = makeTmp(t); twoFeatures(d);
    const one = await prove(d, '--shard', '1/2');
    assert.equal(one.status, 0, one.stdout + one.stderr);
    assert.match(one.stdout, /PROVEN {3}a\.one/);
    assert.doesNotMatch(one.stdout, /b\.two/);
    assert.equal(existsSync(join(d, '.siso/receipts/features/b.two.json')), false, 'shard 1/2 leaves b.two to shard 2/2');
    const two = await prove(d, '--shard', '2/2');
    assert.equal(two.status, 0, two.stdout + two.stderr);
    assert.match(two.stdout, /PROVEN {3}b\.two/);
    assert.doesNotMatch(two.stdout, /a\.one/);
    assert.equal((await prove(d, '--check')).status, 0, 'the two shards together leave every feature proven');
    // The committed costs weigh the shards: the costlier proof goes first, to shard 1/2.
    put(d, { 'packages/truth/proof-costs.json': { 'a.one': 1, 'b.two': 9000 } });
    const heavy = await prove(d, '--check', '--shard', '1/2');
    assert.equal(heavy.status, 0, heavy.stdout + heavy.stderr);
    assert.match(heavy.stdout, /PROVEN {3}b\.two/);
    assert.doesNotMatch(heavy.stdout, /a\.one/);
    const bads = [['--shard', '3/2'], ['--shard', '0/2'], ['--shard', 'half'], ['--shard', '1/2', '--only', 'a.one'], ['--jobs', '0'],
      ['--check', '--verify-live'], ['--changed', 'main']];
    for (const bad of bads) {
      assert.equal((await prove(d, ...bad)).status, 2, bad.join(' '));
    }
  });
  test('--jobs 2 proves features side by side, each with its own receipt', async (t) => {
    const d = makeTmp(t); twoFeatures(d);
    const r = await prove(d, '--jobs', '2', '--verify-live');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}a\.one/);
    assert.match(r.stdout, /PROVEN {3}b\.two/);
    assert.deepEqual(receiptOf(d).planted, { mutants: ['M-1'], killed: ['M-1'] });
  });
  test('receipts land after the last run, so no verifier sees the tree change under it (tools.kb at --jobs 2)', async (t) => {
    const d = makeTmp(t); twoFeatures(d, ' && after');
    const r = await prove(d, '--verify-live', () => (existsSync(join(d, '.siso/receipts/features/a.one.json')) ? 1 : 0));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}b\.two/, 'a.one was proven first, yet its receipt was not on disk while b.two ran');
    assert.deepEqual(receiptOf(d).planted, { mutants: ['M-1'], killed: ['M-1'] });
  });
  test('RED: --verify-live re-checks every receipt after the last run, so a verifier that edits another feature\'s input is caught', async (t) => {
    const d = makeTmp(t); twoFeatures(d, ' && after');
    const r = await prove(d, '--verify-live', () => { appendFileSync(join(d, 'packages/a/a.ts'), '// edited\n'); return 0; });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /PROVEN {3}a\.one/, 'a.one was proven before b.two ran');
    assert.match(r.stdout, /UNPROVEN a\.one: .*re-checked after every run/);
    const plain = await prove(d, () => { appendFileSync(join(d, 'packages/a/a.ts'), '// again\n'); return 0; });
    assert.equal(plain.status, 0, 'only --verify-live looks again');
  });
  type Greens = { ground: { tree: string }; runs: { command: string; exit: number }[] };
  const greensOf = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Greens;
  test('--clean-elsewhere leaves out the run the tests job makes, says so, and leaves no receipt that looks whole', async (t) => {
    const d = makeTmp(t), file = join(d, '.out/greens/one.json'); fixture(d);
    put(d, { 'packages/a/a.test.ts': `// @isolated\n${readFileSync(join(d, 'packages/a/a.test.ts'), 'utf8')}` });
    const r = await prove(d, '--verify-live', '--clean-elsewhere', '--greens', file);
    assert.deepEqual([r.status, verifierRuns(r.cmds)], [0, 0], r.stdout);
    assert.equal(r.stdout, 'ONE GREEN a.one: planted red killed, inputs hash current; siso-greens counts the other green\n');
    assert.deepEqual(greensOf(file).runs.map((x) => [x.command, x.exit]), [[VERIFIER, 0]]);
    assert.equal(greensOf(file).ground.tree, treeSha(d));
    assert.equal(receiptOf(d).runs.length, 1);
    assert.equal((await prove(d, '--check')).status, 1, 'one green is no proof to whoever reads the receipt alone');
    const again = await prove(d, '--clean-elsewhere', '--greens', file, { clean: { tree: 'another' } });
    assert.deepEqual([again.status, verifierRuns(again.cmds), greensOf(file).runs.length], [0, 1, 1], 'the run it did count is made again');
    writeFileSync(join(d, 'packages/a/a.ts'), 'export const a = (x: number): number => {\n  return x + 5;\n};\n');
    assert.equal((await prove(d, '--clean-elsewhere', '--greens', file)).status, 1, 'its own run is still judged here');
    assert.equal((await prove(d, '--clean-elsewhere')).status, 2, 'nobody would count the greens');
  });
  test('without --clean-elsewhere, as in a certification, every receipt is whole by itself; so is one of a file the tests job runs in company', async (t) => {
    const d = makeTmp(t), file = join(d, '.out/greens/one.json'); fixture(d);
    for (const flags of [[], ['--clean-elsewhere']]) {
      const r = await prove(d, '--verify-live', ...flags, '--greens', file);
      assert.deepEqual([r.status, verifierRuns(r.cmds)], [0, 1], r.stdout);
      assert.match(r.stdout, /^PROVEN {3}a\.one/);
      assert.equal(receiptOf(d).runs.length, 2);
      assert.deepEqual(greensOf(file).runs.map((x) => x.command), [VERIFIER, VERIFIER]);
      assert.equal((await prove(d, '--check')).status, 0);
    }
  });
  test('a verifier of two files is two commands, and each has its second run beside the mistakes', async (t) => {
    const d = makeTmp(t); fixture(d, 'node --test packages/a/a.test.ts packages/a/b.test.ts');
    put(d, { 'packages/a/b.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('b', () => { assert.ok(true); });\n" });
    const r = await prove(d), ran = (p: string): number => r.cmds.filter((c) => c === pinTap(`node --test ${p}`)).length;
    assert.deepEqual([r.status, ran('packages/a/a.test.ts'), ran('packages/a/b.test.ts')], [0, 1, 1], r.stdout);
    assert.deepEqual(receiptOf(d).runs.map((x) => x.tests), [2, 2]);
  });
  test('usage: an unknown flag, an unknown --only and a missing feature map exit 2', async (t) => {
    const d = makeTmp(t); fixture(d);
    assert.equal((await prove(d, '--nope')).status, 2);
    const unknown = await prove(d, '--only', 'x.y');
    assert.deepEqual([unknown.status, unknown.stderr], [2, 'siso-prove: --only x.y: no such feature']);
    assert.equal((await prove(makeTmp(t), '--check')).status, 2);
  });
  test('the old labs-gen prover and the old name are gone', () => {
    for (const gone of ['packages/knowledge/labs-gen/bin/siso-prove.ts', 'packages/knowledge/labs-gen/src/prove.ts', 'packages/truth/bin/siso-prove-features.ts']) {
      assert.equal(existsSync(new URL(`../../../${gone}`, import.meta.url)), false, gone);
    }
  });
});
