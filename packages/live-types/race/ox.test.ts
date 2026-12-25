// ox.ts is the referee of lint_ox.rs, so it is tried too: a stand-in that asks a cold oxlint each time gives every right answer, and one that
// gives its first answer for ever is told. The real program is raced in .github/workflows/live-types.yml.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp, put } from '../../../test-support/harness.ts';
import { run } from './race.api.ts';
import type { Run } from './race.api.ts';

const OX = fileURLToPath(new URL('./ox.ts', import.meta.url)), HERE = fileURLToPath(new URL('.', import.meta.url));
const TOOL = `${process.execPath},${fileURLToPath(new URL('../../../node_modules/oxlint/bin/oxlint', import.meta.url))},none`;
const FIRST = `#!/bin/sh\nwhile read -r l; do case $l in ask*) echo "0 1000 1 listed ${'0'.repeat(32)} 1 []";; esac; done\n`;

describe('the oxlint race', { concurrency: true }, () => {
  const race = async (t: TestContext, name: 'honest' | 'first', ...args: string[]): Promise<Run> => {
    const box = realpathSync(makeTmp(t, 'ox')), program = join(box, name), temp = join(box, 'temp');
    mkdirSync(temp);
    if (name === 'honest') copyFileSync(join(HERE, 'fixtures/ox-stand-in.cjs'), program);
    else writeFileSync(program, FIRST);
    chmodSync(program, 0o755);
    const [verb = '', ...rest] = args, r = await run(process.execPath, [OX, verb, program, TOOL, ...rest], box, { TMPDIR: temp });
    assert.deepEqual(readdirSync(temp), [], 'what it made is gone');
    return r;
  };

  test('random: a right program gives the answers of a cold run', async (t) => {
    const r = await race(t, 'honest', 'random', '4', '14');
    assert.match(r.out, /^seed 4: 14 edits, 0 different; at each \d\.\d files judged in 1\.0 ms, 0\.0 rings and [1-9]\.\d other findings /, r.err);
    assert.match(r.out, / from memory 15 times; else \n$/);
    assert.equal(r.code, 0);
  });

  test('random: one that never looks again is told, with the edit and what is missing', async (t) => {
    const r = await race(t, 'first', 'random', '4', '3');
    assert.match(r.out, /^WRONG 0 at first.*: too much ; missing \w+\/\S+ /);
    assert.match(r.out, /\nseed 4: 3 edits, [3-7] different; /);
    assert.equal(r.code, 1);
  });

  test('tree: a real worktree is raced and put back, and one with changes of its own is left alone', async (t) => {
    const box = makeTmp(t, 'ox-tree'), tree = join(box, 'tree');
    const git = async (...a: string[]): Promise<string> => (await run('git', ['-C', tree, '-c', 'user.name=r', '-c', 'user.email=r@localhost', ...a], box)).out;
    mkdirSync(tree);
    put(tree, { 'c.json': '{ "plugins": ["import"], "rules": { "import/default": "error" } }' });
    for (const n of ['1', '2', '3']) put(tree, { [`src/f${n}.ts`]: `import { v as a } from './f${n === '3' ? '1' : '3'}.ts';\nexport const v = [a];\n` });
    await git('init', '-q', '--template=');
    await git('add', '-A');
    await git('commit', '-qm', 'one');
    const args = [tree, 'c.json', 'src', '**/none/**'], r = await race(t, 'honest', 'tree', '2', '12', ...args);
    assert.match(r.out, /^seed 2: 12 edits, 0 different; /, r.err);
    assert.equal(r.code, 0);
    assert.equal(await git('status', '--porcelain'), '');
    put(tree, { 'src/mine.ts': 'export const mine = 1;\n' });
    const refused = await race(t, 'honest', 'tree', '2', '12', ...args);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /has changes of its own/);
    assert.equal(await git('status', '--porcelain'), '?? src/mine.ts\n');
  });

  test('refuses: a program that answers from memory in a tree it cannot know is told, once for each', async (t) => {
    const r = await race(t, 'first', 'refuses'), lines = r.out.trim().split('\n');
    assert.equal(lines.length, 16, r.err);
    for (const l of lines) assert.match(l, /^WRONG an? [a-z ]+: an answer from memory$/);
    assert.equal(r.code, 1);
  });

  test('cases: each edit shows something, a right program has them all right, and one that never looks again is told', async (t) => {
    // A share of them: all are tried with the real program, and told there too when an edit shows nothing.
    const [good, bad] = await Promise.all([race(t, 'honest', 'cases', '1/5'), race(t, 'first', 'cases', '2/5')]);
    assert.match(good.out, /^(?:ok {4}[a-zA-Z. ,]+\n){24}12 cases, each twice, 0 wrong\n$/, good.err);
    assert.equal(good.code, 0);
    assert.doesNotMatch(bad.out, /^ok/m);
    assert.equal(bad.code, 1);
  });

  test('plants: every mistake finds its place in lint_ox.rs, and a program that is not what the source says is told', async (t) => {
    const box = realpathSync(makeTmp(t, 'ox-plants')), bin = join(box, 'bin'), program = join(box, 'first');
    mkdirSync(bin);
    writeFileSync(program, FIRST, { mode: 0o755 });
    const build = `mkdir -p target/release && cp '${program}' target/release/lint-race`;
    writeFileSync(join(bin, 'cargo'), `#!/bin/sh\n[ "$*" = 'build --release --locked --quiet' ] || exit 9\n${build}\n`, { mode: 0o755 });
    const PATH = `${bin}${delimiter}${process.env['PATH'] ?? ''}`;
    const r = await run(process.execPath, [OX, 'plants', join(box, 'work'), TOOL, '0/64', '2'], box, { PATH });
    assert.match(r.out, /^LIVED nothing planted: [a-z ,]+, step 0: it said ; cold: packages\/a\/a\.ts /, r.err);
    assert.match(r.out, /\nshare 0\/64 of \d\d mistakes planted, 1 not caught\n$/);
    assert.equal(r.code, 1);
  });

  test('door: a program that says the same of every tree, and does not stay, is told', async (t) => {
    const box = realpathSync(makeTmp(t, 'ox-door')), program = join(box, 'mute');
    writeFileSync(program, `#!/bin/sh\n[ "$1" = oxlint ] && echo '1 files, state ${'0'.repeat(32)}'\nexit 0\n`, { mode: 0o755 });
    const r = await run(process.execPath, [OX, 'door', program, TOOL, '4', '3'], box, { TMPDIR: box });
    assert.match(r.out, /^WRONG 0 at first, tree 1, lint: it said ; alone: \w+\/\S+ /, r.err);
    assert.match(r.out, /\nWRONG 3: 0 programs that stay, not one\n/);
    assert.match(r.out, /\nWRONG another build is there: programs 0 0 0, it said /);
    assert.match(r.out, /\nWRONG an older build is there, asked : /);
    assert.match(r.out, /\n3 edits in each of two trees, 23 answers, 23 from memory, \d+ wrong\n$/);
    assert.deepEqual(readdirSync(box), ['mute'], 'what it made is gone');
    assert.equal(r.code, 1);
  });

  test('a verb it does not know is told how it is used', async () => {
    const r = await run(process.execPath, [OX, 'trees'], HERE);
    assert.equal(r.code, 64);
    assert.equal(r.err, 'use: ox.ts random|tree|cases|refuses|door|plants ...');
  });
});
