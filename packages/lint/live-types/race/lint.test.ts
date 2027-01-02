// lint.ts is the referee of lint.rs, so it is tried too: a stand-in that asks a cold ast-grep each time passes every case, step by step, and
// one that gives its first answer for ever fails each of them (fixtures/lint-stand-in.cjs).
// The real program takes the same cases in .github/workflows/live-types.yml, and `door` needs that program: it is only taken there.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { astGrep } from '../../../../bin/siso-types.ts';
import { makeTmp, put } from '../../../../test-support/harness.ts';
import { run } from './race.api.ts';
import type { Run } from './race.api.ts';

const LINT = fileURLToPath(new URL('./lint.ts', import.meta.url)), HERE = fileURLToPath(new URL('.', import.meta.url));

type Name = 'honest' | 'first';
/** Says for ever what is true at first: each tree is clean. */
const FIRST = `#!/bin/sh\nwhile read -r what n; do [ "$what" = ask ] && echo "$n 5 3 clean ${'0'.repeat(32)} 3"; done\nexit 0\n`;
function standIn(t: TestContext, name: Name): { box: string; program: string } {
  const box = realpathSync(makeTmp(t, 'lint')), program = join(box, name);
  if (name === 'honest') copyFileSync(join(HERE, 'fixtures/lint-stand-in.cjs'), program);
  else writeFileSync(program, FIRST);
  chmodSync(program, 0o755);
  return { box, program };
}
const lines = (r: Run): string[] => r.out.trim().split('\n');

const STEPS = `
ok    a folder that could not be read for a while | at first | shut | open again
ok    a lane that is dropped ends its tool | at first
ok    a link that points elsewhere | at first | link | points elsewhere | its file mended | its file broken | leads nowhere | leads somewhere again
ok    a new file, a gone one, a moved one | at first | new | gone | in new folders | folder moved | to a name that the rule leaves out | and back
ok    a rule changed while the tool runs, and put back after | at first | the tool read other rules
ok    a rule saved while the tool runs | at first | the new rule
ok    a rule that only hints fails no check | at first | a warning | an error | let through | let through for a rule that is gone | a comment that nothing needs
ok    a script in a page | at first | fine | wrong | .htm
ok    a tool that dies, or reads less than it was given | at first | says nothing | killed | well again | may not be opened | may be opened | no text | empty
ok    a wrong file that is moved to and fro is never missed | at first
ok    an edit, and back | at first | edit | back | again
ok    another file saved while the tool runs | at first | the other file
ok    git no longer ignores a folder that is left out | at first | ignored | not ignored
ok    saved just after the tool read it | at first | late save
ok    saved while the tool runs, and put back after | at first | the tool saw other bytes
ok    saves of one size, close together | at first
`.trim().split('\n');
const LISTS = [
  ['the ignore list', 'at first', 'fixtures', 'no longer ignored', 'ignored again', 'hidden: a walk leaves it out, by name it is judged',
    'git ignores it, by name it is judged', 'git ignores it, never judged', 'git holds it'],
  ['the rules: one changed, a new one, one gone, the config', 'at first', 'left out by the rule', 'a rule changed', 'back',
    'a new rule in a new folder', 'rule gone', 'the config names more', 'a word nobody knows', 'endings that are judged', 'an ending that is not'],
  ['the tool itself is another', 'at first', 'one that finds nothing', 'the real one'],
].map((l) => `ok    ${l.join(' | ')}`);

/** What it says when the first answer comes for ever: each case ends at the first step that wants another. */
const NEVER_NEW = `
WRONG a folder that could not be read for a while: shut: clean, not cannot
WRONG a lane that is dropped ends its tool: it said clean, and there was no tool
WRONG a link that points elsewhere: points elsewhere: clean, not found
WRONG a new file, a gone one, a moved one: new: clean, not found
WRONG a rule changed while the tool runs, and put back after: the tool read other rules: clean, not found
WRONG a rule saved while the tool runs: the new rule: clean, not found
WRONG a rule that only hints fails no check: an error: clean, not found
WRONG a script in a page: wrong: clean, not found
WRONG a tool that dies, or reads less than it was given: says nothing: clean, not cannot
WRONG a wrong file that is moved to and fro is never missed: clean 4 of 4 times
WRONG an edit, and back: edit: clean, not found
WRONG another file saved while the tool runs: the other file: clean, not found
WRONG git no longer ignores a folder that is left out: not ignored: clean, not cannot
WRONG saved just after the tool read it: late save: clean, not found
WRONG saved while the tool runs, and put back after: the tool saw other bytes: clean, not found
WRONG saves of one size, close together: missed 4 times
WRONG the ignore list: no longer ignored: clean, not found
WRONG the rules: one changed, a new one, one gone, the config: a rule changed: clean, not found
WRONG the tool itself is another: the real one: clean, not found
WRONG two worktrees: one is wrong: clean clean, not found clean
20 cases, 20 wrong
`.trim().split('\n');

/** Seed 10 on the two trees: each edit, and what the race then says.
 *  The rule at 5 brings a finding in a file that nobody touched, and the other commit at 11 takes all of them away. */
const ROWS = `
first answers: _ ms, 14 files judged, clean 0 | _ ms, 10 files judged, clean 0
ok    1 tree 1 a fault bin/b3.ts: _ ms, 10 files judged, found 1
ok    2 tree 0 a fault bin/b5.ts: _ ms, 14 files judged, found 1
ok    3 tree 0 another name bin/b5.ts: _ ms, 14 files judged, found 1
ok    4 tree 0 as in the commit packages/p5/src/a.ts: _ ms, 14 files judged, found 1
ok    5 tree 0 a rule packages/p3/src/a.ts: _ ms, 14 files judged, found 2
ok    6 tree 0 its folder moved packages/p3/src/a.ts: _ ms, 14 files judged, found 2
ok    7 tree 0 as in the commit bin/b6.ts: _ ms, 14 files judged, found 2
ok    8 tree 0 the text of another tree bin/b2.ts: _ ms, 14 files judged, found 2
ok    9 tree 1 a new file bin/b2.ts: _ ms, 11 files judged, found 2
ok    10 tree 0 a rule bin/b1.ts: _ ms, 14 files judged, found 2
ok    11 tree 1 another commit bin/b3.ts: _ ms, 6 files judged, clean 0
ok    12 tree 1 a comment test/left-out.test.ts: _ ms, 6 files judged, clean 0
12 edits, 0 different, 10 answers red, 0 times "cannot"
`.trim().split('\n');

describe('the lint race', { concurrency: true }, () => {
  const cases = async (t: TestContext, name: Name): Promise<Run> => {
    const { box, program } = standIn(t, name);
    const temp = join(box, 'temp');
    mkdirSync(temp);
    const r = await run(process.execPath, [LINT, 'cases', program, astGrep(), '4'], box, { TMPDIR: temp });
    assert.deepEqual(readdirSync(temp), [], 'what it made is gone');
    return r;
  };

  test('cases: every step is taken, and a right program passes', async (t) => {
    const r = await cases(t, 'honest');
    assert.deepEqual(lines(r).toSorted(), ['20 cases, 0 wrong', ...STEPS, ...LISTS, 'ok    two worktrees'].toSorted(), r.err);
    assert.equal(r.code, 0);
  });

  test('cases: one that never looks again fails each of them', async (t) => {
    const r = await cases(t, 'first');
    assert.deepEqual(lines(r).map((l) => l.replace(/(clean) 0{32} 3,/, '$1,')).toSorted(), NEVER_NEW.toSorted(), r.err);
    assert.equal(r.code, 1);
  });

  /** A repo with a few commits, and a second worktree of it some commits back. */
  const repo = async (box: string): Promise<string> => {
    const tree = join(box, 'tree'), second = join(box, 'second');
    const git = async (...args: string[]): Promise<void> => {
      const r = await run('git', ['-C', tree, '-c', 'user.name=race', '-c', 'user.email=race@localhost', ...args], box);
      assert.equal(r.code, 0, r.err);
    };
    mkdirSync(tree);
    await git('init', '-q', '--template=');
    const rule = (id: string, word: string): string => `id: ${id}\nlanguage: typescript\nseverity: error\nmessage: m\n${
      id === 'empty' ? 'ignores:\n  - "**/*.test.ts"\n' : ''}rule:\n  pattern: '${word}'\n`;
    put(tree, {
      'sgconfig.yml': 'ruleDirs:\n  - packages/lint/ast-grep/rules\n', '.gitignore': 'node_modules/\n.out/\n',
      'packages/lint/ast-grep/rules/empty.yml': rule('empty', 'try { $$$A } catch {}'), 'packages/lint/ast-grep/rules/eval.yml': rule('eval', 'eval($A)'),
    });
    for (const n of ['1', '2', '3', '4', '5', '6']) {
      const text = `export const a = ${n};\n`;
      put(tree, { [`packages/p${n}/src/a.ts`]: text, [`bin/b${n}.ts`]: text, 'test/same.ts': text, 'test/left-out.test.ts': 'try { f(); } catch {}\n' });
      await git('add', '.');
      await git('commit', '-qm', n);
    }
    await git('worktree', 'add', '-q', '--detach', second, 'HEAD~2');
    return `${tree},${second}`;
  };
  const random = async (t: TestContext, name: Name, edits: string): Promise<Run> => {
    const { box, program } = standIn(t, name);
    return run(process.execPath, [LINT, 'random', program, astGrep(), await repo(box), '10', edits], box);
  };

  test('random: a right program gives the answers of a cold run, and one that never looks again does not', async (t) => {
    const [right, wrong] = await Promise.all([random(t, 'honest', '12'), random(t, 'first', '4')]);
    assert.equal(right.code, 0, right.out + right.err);
    const said = lines(right).map((l) => l.replace(/\d+ ms/g, '_ ms'));
    assert.deepEqual(said.slice(0, -3), ROWS);
    // The seconds. Only Linux says how much a running program has used.
    assert.match(said.slice(-3).join('\n'), new RegExp(`^after an edit: _ ms \\(middle\\), \\d+ \\(worst\\), \\d+ files judged; else _ ms\n` +
      `processor seconds a question, .*: ${process.platform === 'linux' ? String.raw`[0-4]\.\d{3}` : 'NaN'}\n` +
      String.raw`ast-grep cold over the folders: \d\.\d\d processor seconds, \d+\.\d\d s$`));
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /\n4 edits, 4 different, 0 answers red, 0 times "cannot"\n/);
  });

  test('plants: every mistake finds its place in lint.rs, and a program that is not what the source says is told', async (t) => {
    const { box, program } = standIn(t, 'first'), bin = join(box, 'bin');
    mkdirSync(bin);
    // This cargo builds the stand-in with the mistake, whatever the source says.
    const build = `mkdir -p target/release && cp '${program}' target/release/lint-race`;
    writeFileSync(join(bin, 'cargo'), `#!/bin/sh\n[ "$*" = 'build --release --locked --quiet' ] || exit 9\n${build}\n`, { mode: 0o755 });
    const PATH = `${bin}${delimiter}${process.env['PATH'] ?? ''}`;
    const r = await run(process.execPath, [LINT, 'plants', join(box, 'work'), astGrep(), '0/28', '4'], box, { PATH });
    const [bare = '', sum] = lines(r);
    assert.match(bare, /^LIVED nothing planted: .+: clean /, r.err);
    assert.equal(sum, 'share 0/28 of 26 mistakes planted, 1 not caught');
    assert.equal(r.code, 1);
  });

  test('a verb it does not know is told how it is used', async () => {
    const r = await run(process.execPath, [LINT, 'case'], HERE);
    assert.equal(r.code, 64);
    assert.equal(r.err, 'use: lint.ts cases|random|door|plants ...');
  });
});
