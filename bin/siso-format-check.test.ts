// P16: the shape rules. A 161-character line in a clean file is red (160 is not); 100 new source lines without a lowered
// budget are red; --write lowers the baseline and refuses to run while a finding is open, so it never raises it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../test-support/harness.ts';
import { BUDGET_FILE, checkBudget, checkShape, defaultBase, main, measure, readBase, readBudget, renderBudget, shrink } from './siso-format-check.ts';

const lines = (n: number, prefix: string): string => Array.from({ length: n }, (_, i) => `export const ${prefix}${i} = ${i};\n`).join('');
function fixture(t: Parameters<typeof makeTmp>[0]): string {
  const repo = makeTmp(t, 'shape');
  put(repo, { 'src/a.ts': lines(10, 'a'), 'src/a.test.ts': lines(50, 't'), [BUDGET_FILE]: renderBudget({ lineLength: 160, sourceLines: 10, overLong: {} }) });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  return repo;
}
const run = (repo: string, ...args: string[]): number => main(['--repo', repo, ...args]);

test('P16: a 161-character line is red, a 160-character one is not; test files do not count toward the source budget', (t) => {
  const repo = fixture(t);
  assert.equal(run(repo), 0);
  put(repo, { 'src/b.ts': `// ${'x'.repeat(157)}\n` });
  assert.deepEqual(checkShape(measure(repo, 160), readBudget(repo)).map((f) => f.rule), ['shape/source-budget'], 'a 160-character line is within the rule');
  put(repo, { 'src/b.ts': `// ${'x'.repeat(158)}\n` });
  const red = checkShape(measure(repo, 160), { ...readBudget(repo), sourceLines: 11 });
  assert.deepEqual(red.map((f) => [f.rule, f.file, f.line]), [['shape/line-length', 'src/b.ts', 1]]);
  assert.equal(run(repo), 1);
});

test('P16: adding 100 source lines without lowering anything is red; --write refuses while red and only ever shrinks', (t) => {
  const repo = fixture(t);
  put(repo, { 'src/c.ts': lines(100, 'c') });
  assert.equal(run(repo), 1);
  assert.equal(run(repo, '--write'), 1, '--write refuses with a finding open');
  assert.equal(readBudget(repo).sourceLines, 10, 'the refused write left the budget alone');
  writeFileSync(join(repo, 'src/c.ts'), '');
  put(repo, { 'src/a.ts': lines(4, 'a') });
  assert.equal(run(repo, '--write'), 0);
  assert.equal(readBudget(repo).sourceLines, 4, 'cutting code lowers the budget');
  writeFileSync(join(repo, BUDGET_FILE), renderBudget({ ...readBudget(repo), sourceLines: 400 }));
  let out = '';
  const mOut = t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => { out += String(chunk); return true; });
  try { assert.equal(run(repo), 1, 'an allowance far above the tree is slack'); } finally { mOut.mock.restore(); }
  assert.match(out, /: shape\/budget-slack: /, 'the open finding is printed, not just counted');
  assert.equal(run(repo, '--write'), 0, 'slack alone never refuses the --write that cures it');
  assert.equal(readBudget(repo).sourceLines, 4, 'the cure lowered the slack allowance');
  const b = { lineLength: 160, sourceLines: 50, overLong: { 'x.ts': 3, 'y.ts': 1 } };
  const measured = { sourceLines: 80, overLong: { 'x.ts': [1, 2, 3, 4, 5], 'z.ts': [9] } };
  assert.deepEqual(shrink(b, measured), { lineLength: 160, sourceLines: 50, overLong: { 'x.ts': 3 } },
    'shrink never raises an entry, never adds a file and drops one that went to 0');
  assert.match(readFileSync(join(repo, BUDGET_FILE), 'utf8'), /"schema": "siso\.shape-budget\/1"/);
});

test('V15: a raised budget is red (99999 is slack and a raise); only a release raises it, by at most a tenth', (t) => {
  const repo = makeTmp(t, 'shape-lock');
  const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const git = (...a: string[]): void => { assert.equal(spawnSync('git', [...id, ...a], { cwd: repo }).status, 0); };
  const budget = (sourceLines: number, overLong: Record<string, number> = {}): string => renderBudget({ lineLength: 160, sourceLines, overLong });
  put(repo, { 'src/a.ts': lines(1000, 'a'), 'package.json': '{"version":"1.0.0"}\n', [BUDGET_FILE]: budget(1000) });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'release');
  git('tag', 'v1.0.0');
  assert.equal(defaultBase(repo), 'v1.0.0', 'a package.json written another way: the newest tag');
  assert.equal(run(repo), 0);
  const rules = (): string[] => {
    const m = measure(repo, 160), b = readBudget(repo);
    const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { version: string };
    return [...checkShape(m, b), ...checkBudget(m, b, version, readBase(repo, 'v1.0.0'))].map((f) => f.rule);
  };
  put(repo, { [BUDGET_FILE]: budget(99999) });
  assert.deepEqual(rules(), ['shape/budget-slack', 'shape/budget-raised']);
  assert.equal(run(repo), 1, 'the hand edit to 99999 is red');
  put(repo, { 'src/c.ts': lines(100, 'c'), [BUDGET_FILE]: budget(1100) });
  assert.deepEqual(rules(), ['shape/budget-raised'], 'a raise backed by real code is still red between releases');
  put(repo, { 'package.json': '{"version":"1.1.0"}\n' });
  assert.deepEqual(rules(), [], 'a release may raise it by a tenth');
  assert.equal(run(repo), 0);
  put(repo, { 'src/c.ts': lines(101, 'c'), [BUDGET_FILE]: budget(1101) });
  assert.deepEqual(rules(), ['shape/budget-raised'], 'and no further');
  put(repo, { 'src/c.ts': '', 'src/a.ts': lines(999, 'a'), 'src/long.ts': `// ${'x'.repeat(200)}\n`, 'package.json': '{"version":"1.0.0"}\n' });
  put(repo, { [BUDGET_FILE]: budget(1000, { 'src/long.ts': 1 }) });
  assert.deepEqual(rules(), ['shape/budget-raised'], 'a new over-long allowance between releases is a raise');
  put(repo, { 'src/long.ts': '', 'src/a.ts': lines(1000, 'a'), [BUDGET_FILE]: budget(1000, { 'src/a.ts': 20 }) });
  assert.deepEqual(rules(), ['shape/budget-slack', 'shape/budget-raised'], 'an allowance above its file is slack');
});

test('a new allowance is red when it lands, whether or not the last release has its tag yet', (t) => {
  const repo = makeTmp(t, 'shape-untagged');
  const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const git = (...a: string[]): void => { assert.equal(spawnSync('git', [...id, ...a], { cwd: repo }).status, 0); };
  const long = `// ${'x'.repeat(200)}\n`;
  const land = (version: string, files: Record<string, string>, overLong: Record<string, number>): void => {
    put(repo, { 'package.json': `{\n  "name": "x",\n  "version": "${version}"\n}\n`, ...files });
    put(repo, { [BUDGET_FILE]: renderBudget({ lineLength: 160, sourceLines: 0, overLong }) });
    git('add', '-A');
    git('commit', '-q', '-m', version);
  };
  git('init', '-q', '-b', 'main');
  land('1.0.0', { 'a.test.ts': long + long }, { 'a.test.ts': 2 });
  git('tag', 'v1.0.0');
  land('1.1.0', { 'c.test.ts': '' }, { 'a.test.ts': 2 });
  assert.equal(run(repo), 0, 'a release that waits for its tag');
  land('1.1.0', { 'a.test.ts': '', 'b-real.test.ts': long }, { 'b-real.test.ts': 1 });
  assert.equal(run(repo), 1, 'PLANTED: #245 split a test after 3.26.0 and before its tag; the total fell, and one file is new');
  git('tag', 'v1.1.0', 'HEAD~1');
  assert.equal(run(repo), 1, 'the tag changes nothing');
  land('1.2.0', {}, { 'b-real.test.ts': 1 });
  assert.equal(run(repo), 0, 'the next release may carry it');
  land('1.2.0', { 'c.test.ts': 'c\n' }, { 'b-real.test.ts': 1 });
  git('checkout', '-q', '-b', 'release', 'HEAD~1');
  land('1.3.0', { 'd-real.test.ts': long.repeat(2) }, { 'b-real.test.ts': 1 });
  assert.equal(run(repo), 1, 'a release raises nothing it does not write down');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'release');
  assert.match(defaultBase(repo) ?? '', /^[0-9a-f]{7,}$/);
  assert.equal(readBase(repo, defaultBase(repo) ?? '')?.version, '1.2.0', 'a pull request is checked as a merge: a release still looks at the one before');
  land('1.3.0', { 'c.test.ts': 'cc\n' }, { 'b-real.test.ts': 1 });
  assert.equal(readBase(repo, defaultBase(repo) ?? '')?.version, '1.3.0');
  const released = defaultBase(repo);
  put(repo, { 'package.json': '{\n  "name": "x",\n  "tool": {\n    "version": "7"\n  },\n  "version": "1.3.0"\n}\n' });
  git('commit', '-qam', 'a tool of its own version');
  put(repo, { 'c.test.ts': 'ccc\n' });
  git('commit', '-qam', 'later');
  assert.equal(defaultBase(repo), released, 'another version in the same file is no release');
  put(repo, { 'package.json': '{\n  "name": "x",\n  "version": "1.4.0"\n}\n' });
  assert.equal(readBase(repo, defaultBase(repo) ?? '')?.version, '1.3.0', 'a release that is being made, not committed yet');
});

test('V15: a 5000-line helper under test/ is counted; its tests are not', (t) => {
  const repo = fixture(t);
  put(repo, { 'test/helper.ts': lines(5000, 'h'), 'test/helper.test.ts': lines(70, 'x') });
  put(repo, { 'test-support/more.ts': lines(5, 'm'), 'evals/score.ts': lines(5, 'e') });
  assert.equal(measure(repo, 160).sourceLines, 10 + 5000 + 5 + 5);
  assert.equal(run(repo), 1);
});

test('enforceSourceLines: false lifts LOC ceiling while keeping lineLength enforced', (t) => {
  const repo = fixture(t);
  const b = { schema: 'siso.shape-budget/1', lineLength: 160, sourceLines: 10, enforceSourceLines: false, overLong: {} };
  put(repo, { [BUDGET_FILE]: `${JSON.stringify(b, null, 2)}\n`, 'src/big.ts': lines(500, 'b') });
  assert.equal(run(repo), 0, 'sourceLines growth passes when enforceSourceLines is false');
  put(repo, { 'src/long.ts': `// ${'x'.repeat(200)}\n` });
  assert.equal(run(repo), 1, 'lineLength still fails even when enforceSourceLines is false');
});
