import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFeatureMap } from '../../contract/contract.api.ts';
import { makeTmp, put, runTs } from '../../../test-support/support.ts';
import { ONE_NODE } from '../../testloop/exec.ts';
import { greensFile, joinGreens, unitsOf } from '../lib/greens.ts';
import { treeSha } from '../lib/tree.ts';

const A = 'node --test packages/a/a.test.ts', B = 'node --test packages/a/b.test.ts';
const map = { version: 2, features: [{ id: 'a.one', module: 'a', kind: 'flow', title: 'One', harm: 2, paths: ['packages/a/a.ts'],
  verifier: 'node --test packages/a/a.test.ts packages/a/b.test.ts', planted: ['M-1'] }] };
const parsed = parseFeatureMap(map);
assert.ok(parsed.ok);
const { features } = parsed.value;
const ok = (command: string) => ({ command, exit: 0, harnessOk: true, tests: 3 });

/** A repo, the files two jobs leave in it, and what the join says of them. */
function two(t: Parameters<typeof makeTmp>[0]) {
  const d = makeTmp(t);
  put(d, { 'feature-map.json': map, 'packages/a/a.ts': 'export const a = 1;\n' });
  const tree = treeSha(d);
  const from = (by: string): string => greensFile(d, by, tree, [ok(A), ok(B)]);
  const files = new Map([['tests-1.json', from('tests 1/3')], ['proofs-1.json', from('proofs 1/5')]]);
  const edit = (name: string, from: string | RegExp, to: string): void => {
    const now = files.get(name) ?? '', next = now.replace(from, to);
    assert.notEqual(next, now, `nothing to edit in ${name}`);
    files.set(name, next);
  };
  return { d, tree, files, edit, bad: () => joinGreens(features, files, tree).bad };
}

describe('two clean greens, wherever the runs were made', () => {
  test('a verifier is one command a file, and another kind of command is itself', () => {
    assert.deepEqual(unitsOf('node --test a.test.ts b/c.test.ts a.test.ts'), ['node --test a.test.ts', 'node --test b/c.test.ts']);
    const others = ['node --test --test-name-pattern=x a.test.ts', 'npm run e2e', 'node --test a.test.ts && after'];
    for (const other of others) assert.deepEqual(unitsOf(other), [other]);
  });
  test('one of each job is two; both of one job are two as well', (t) => {
    const { d, tree, files, bad } = two(t);
    assert.deepEqual(joinGreens(features, files, tree), { commands: 2, bad: [] });
    files.delete('tests-1.json');
    files.set('proofs-1.json', greensFile(d, 'proofs 1/5', tree, [ok(A), ok(A), ok(B), ok(B)]));
    assert.deepEqual(bad(), []);
  });
  const one = '1 clean green on this commit, of the 2 it needs';
  test('RED: a job\'s file is missing, or a test file is missing in it', (t) => {
    const { d, tree, files, bad } = two(t);
    files.set('tests-1.json', greensFile(d, 'tests 1/3', tree, [ok(A)]));
    assert.deepEqual(bad(), [`${B} (a.one): ${one}`]);
    files.delete('tests-1.json');
    assert.deepEqual(bad(), [`${A} (a.one): ${one}`, `${B} (a.one): ${one}`]);
    files.clear();
    assert.match(bad()[0] ?? '', /: 0 clean green on this commit/);
  });
  test('RED: a run made as `node FILE` is none of `node --test FILE`', (t) => {
    const { d, tree, files, bad } = two(t);
    files.set('tests-1.json', greensFile(d, 'tests 1/3', tree, [ok(A.replace('--test ', '')), ok(B)]));
    assert.deepEqual(bad(), [`${A} (a.one): ${one}`]);
  });
  test('RED: the same green handed in twice is one', (t) => {
    const { files, bad } = two(t);
    files.set('proofs-1.json', files.get('tests-1.json') ?? '');
    assert.deepEqual(bad().map((x) => x.split(': ')[1]), [one, one]);
  });
  test('RED: another tree, and a run that wrote into the repo', (t) => {
    const { d, tree, files, edit, bad } = two(t);
    edit('tests-1.json', tree, 'elsewhere');
    assert.deepEqual(bad(), [A, B].map((c) => `${c} (a.one): ${one}; tests 1/3 ran on another tree: elsewhere`));
    put(d, { 'left-behind.txt': 'x' });
    files.set('tests-1.json', greensFile(d, 'tests 1/3', tree, [ok(A), ok(B)]));
    assert.match(bad()[0] ?? '', /tests 1\/3 ran on another tree: changed during the runs/);
  });
  test('RED: another node, platform, processor or variable, and it says which', (t) => {
    for (const key of ['node', 'platform', 'arch', 'TZ', 'SISO_TIME_SCALE', 'PG_BIN', 'SISO_PG_TMP', 'NODE_OPTIONS']) {
      const { edit, bad } = two(t);
      edit('tests-1.json', new RegExp(`"${key}": "[^"]*"`), `"${key}": "other"`);
      const said = bad();
      assert.equal(said.length, 2, key);
      assert.match(said[0] ?? '', new RegExp(`packages/a/a\\.test\\.ts \\(a\\.one\\): its greens ran on unlike ground: ${key} other / `));
    }
  });
  test('RED: one skipped test, one red run or no test at all, however many greens stand beside it', (t) => {
    const spoil = [[{ harnessOk: false }, 'exit 0, 3 tests, not all of them passed'], [{ exit: 1 }, 'exit 1, 3 tests'], [{ exit: null }, 'exit null, 3 tests'],
      [{ tests: 0 }, 'exit 0, 0 tests'], [{ kept: 'cached' }, 'a kept pass, nothing ran: cached']] as const;
    for (const [with_, why] of spoil) {
      const { d, tree, files, bad } = two(t);
      files.set('more.json', greensFile(d, 'tests 2/3', tree, [{ ...ok(A), ...with_ }]));
      assert.deepEqual(bad(), [`${A} (a.one): not a clean green in tests 2/3 (${why})`]);
    }
  });
  test('RED: one of the two ran fewer tests than the other', (t) => {
    const { d, tree, files, bad } = two(t);
    files.set('tests-1.json', greensFile(d, 'tests 1/3', tree, [{ ...ok(A), tests: 2 }, ok(B)]));
    assert.deepEqual(bad(), [`${A} (a.one): its greens did not run the same tests: 2 in tests 1/3, 3 in proofs 1/5`]);
  });
  test('RED: a file that cannot be read says so and counts for nothing', (t) => {
    const { files, bad } = two(t);
    for (const [text, why] of [['{', 'not JSON'], ['{}', 'not a siso.clean-runs/1 file'],
      ['{"schema":"siso.clean-runs/1","ground":{},"runs":[{}]}', 'a run without a name or a command']] as const) {
      files.set('odd.json', text);
      assert.deepEqual(bad(), [`odd.json: ${why}`]);
    }
  });
  test('the command: exit 0 with both jobs\' files, exit 1 naming the test file without one of them, exit 2 without a folder', (t) => {
    const { d, files } = two(t), say = (...args: string[]) => runTs('packages/truth/bin/siso-greens.ts', ['--repo', d, ...args]);
    put(d, { '.out/g/x/tests-1.json': files.get('tests-1.json') ?? '', '.out/g/proofs-1.json': files.get('proofs-1.json') ?? '' });
    const good = say(join(d, '.out/g'));
    const said = 'siso-greens: all 2 commands of 1 features were green twice on this commit, read from 2 files\n';
    assert.deepEqual([good.status, good.stdout], [0, said], good.stderr);
    writeFileSync(join(d, '.out/g/proofs-1.json'), readFileSync(join(d, '.out/g/x/tests-1.json')));
    const red = say(join(d, '.out/g'));
    assert.equal(red.status, 1);
    assert.match(red.stdout, /^RED node --test packages\/a\/a\.test\.ts \(a\.one\): 1 clean green/);
    assert.equal(say(join(d, 'nowhere')).status, 2);
  });
  test('siso-test --greens runs a file as its verifier names it, and writes down the red, the skipping, and none that shared a process', (t) => {
    const d = makeTmp(t), head = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n", own = `// @isolated\n${head}`;
    put(d, {
      'package.json': { name: 'x', type: 'module' },
      'feature-map.json': { ...map, features: [{ ...map.features[0], verifier: 'node --test src/green.test.ts src/red.test.ts' }] },
      'src/green.test.ts': `${own}test('g', () => { assert.ok(true); });\n`, 'src/red.test.ts': `${own}test('r', () => { assert.ok(false); });\n`,
      'src/skips.test.ts': `${own}test('s', () => { assert.ok(true); });\ntest.skip('later', () => { assert.ok(true); });\n`,
      'src/pure.test.ts': `${head}test('p', () => { assert.ok(true); });\n`,
    });
    const file = join(d, '.out/greens/tests.json');
    const names = ['green', 'red', 'skips', 'pure'].map((x) => `src/${x}.test.ts`);
    const r = runTs('bin/siso-test.ts', ['--repo', d, '--mode=cold', '--trace=off', '--greens', file, ...names]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    type Run = { command: string; exit: number; harnessOk: boolean; tests: number };
    const got = JSON.parse(readFileSync(file, 'utf8')) as { ground: { tree: string }; runs: Run[] };
    assert.equal(got.ground.tree, treeSha(d));
    assert.deepEqual(got.runs.map((x) => [x.command, x.exit, x.harnessOk, x.tests]),
      [['node --test src/green.test.ts', 0, true, 1], ['node --test src/red.test.ts', 1, false, 1],
        [`node ${ONE_NODE ? '' : '--test '}src/skips.test.ts`, 1, false, 2]]);
  });
  test('siso-test --greens says of a pass it kept that nothing ran', (t) => {
    const d = makeTmp(t), file = join(d, '.out/greens/tests.json');
    put(d, { 'package.json': { name: 'x', type: 'module' }, 'src/a.test.ts':
      "// @isolated\nimport { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('g', () => { assert.ok(true); });\n" });
    const kept = (): (string | undefined)[] => {
      const r = runTs('bin/siso-test.ts', ['--repo', d, '--trace=off', '--greens', file, 'src/a.test.ts']);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return (JSON.parse(readFileSync(file, 'utf8')) as { runs: { kept?: string }[] }).runs.map((x) => x.kept);
    };
    assert.deepEqual([kept(), kept()], [[undefined], ['cached']]);
  });
});
