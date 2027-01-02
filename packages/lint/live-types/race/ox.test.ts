// ox.ts is the referee of lint_ox.rs, so it is tried too: a stand-in that asks a cold oxlint each time gives every right answer, and one that
// gives its first answer for ever is told. The real program is raced in .github/workflows/live-types.yml.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp, put } from '../../../../test-support/harness.ts';
import { run } from './race.api.ts';
import type { Run } from './race.api.ts';

const OX = fileURLToPath(new URL('./ox.ts', import.meta.url)), HERE = fileURLToPath(new URL('.', import.meta.url));
const TOOL = `${process.execPath},${fileURLToPath(new URL('../../../../node_modules/oxlint/bin/oxlint', import.meta.url))},none`;
const FIRST = `#!/bin/sh\nwhile read -r l; do case $l in ask*) echo "0 1000 1 listed ${'0'.repeat(32)} 1 []";; esac; done\n`;
const EXTRA = '#!/bin/sh\nwhile read -r l; do case $l in ask*) ' +
  'echo \'0 1000 1 listed all·run 1 [{"filename":"x.ts","code":"x","message":"x","labels":[]}]\';; esac; done\n';

const SEED5_LABELS = [
  'WRONG 0 at first, all of tools/t1.js while it works, a mix', 'WRONG 0 at first, all of tools/t1.js while it works',
  'WRONG 1 gone tools/t0.ts', 'WRONG 2 all of packages/b/index.ts, the tsconfig while it works, a mix',
  'WRONG 2 all of packages/b/index.ts, the tsconfig while it works', 'WRONG 3 one statement packages/a/sub/index.ts',
  'WRONG 4 type or not packages/b/b1.api.ts', 'WRONG 5 the same bytes apps/c1.ts',
  'WRONG 6 one statement apps/s.min.js', 'WRONG 7 all of packages/b/b1.api.ts',
  'WRONG 8 all of packages/a/f1.ts, the files of the commit while it works', 'WRONG 9 all of packages/a/sub/index.ts',
  'WRONG 10 the tsconfig', 'WRONG 11 all of apps/off/o.ts', 'WRONG 12 new packages/a/f0.ts',
  'WRONG 13 half written packages/a/f0.js', 'WRONG 14 a rule, gone apps/c0.mjs while it works, a mix',
  'WRONG 14 a rule, gone apps/c0.mjs while it works', 'WRONG 15 one statement apps/c1.ts, type or not apps/s.min.js while it works, a mix',
  'WRONG 15 one statement apps/c1.ts, type or not apps/s.min.js while it works', 'WRONG 16 the same bytes tools/t1.js',
  'WRONG 17 what git ignores: old.ts f1.ts', 'WRONG 18 what git ignores: old.ts, a comment packages/b/b1.api.ts while it works, a mix',
  'WRONG 18 what git ignores: old.ts, a comment packages/b/b1.api.ts while it works', 'WRONG 19 new apps/c0.mjs, the tsconfig while it works, a mix',
  'WRONG 19 new apps/c0.mjs, the tsconfig while it works', 'WRONG 20 all of packages/a/F2.tsx', 'WRONG 21 a package.json',
  'WRONG 22 gone packages/a/sub.ts', 'WRONG 23 new tools/t0.ts', 'WRONG 24 taken back tools/t0.ts', 'WRONG 25 a package.json',
  'WRONG 26 all of packages/a/f0.ts', 'WRONG 27 an installed package', 'WRONG 28 one statement packages/a/f0.ts',
  'WRONG 29 one statement packages/b/index.ts', 'WRONG 30 one statement packages/a/F2.tsx', 'WRONG 31 an installed package',
  'WRONG 32 one statement apps/c0.mjs', 'WRONG 33 one statement packages/a/F2.tsx', 'WRONG 34 a comment apps/off/o.ts',
  'WRONG 35 one statement apps/s.min.js',
];

const TREE5_LABELS = [
  'WRONG 0 at first', 'WRONG 1 gone src/f3.ts, a re-export src/f8.ts src/f9.ts while it works, a mix',
  'WRONG 1 gone src/f3.ts, a re-export src/f8.ts src/f9.ts while it works', 'WRONG 2 moved src/f9.ts', 'WRONG 3 moved src/f5.ts',
  'WRONG 4 a comment src/f7.ts src/f1.ts', 'WRONG 5 a default export src/f8.ts src/f4.ts',
  'WRONG 6 a whole module src/f4.ts src/f10.ts, a named import src/f4.ts src/f2.ts while it works, a mix',
  'WRONG 6 a whole module src/f4.ts src/f10.ts, a named import src/f4.ts src/f2.ts while it works',
  'WRONG 7 a default export src/f8.ts src/f6.ts, gone src/f2.ts while it works, a mix',
  'WRONG 7 a default export src/f8.ts src/f6.ts, gone src/f2.ts while it works', 'WRONG 8 as in the commit',
  "WRONG 9 type or not src/f9.ts import { v as a } from './f10.ts';", 'WRONG 10 moved src/f2.ts',
  'WRONG 11 a default import src/f3.ts src/f3.ts',
  'WRONG 12 a default import src/f5.ts src/f7.ts, a default import src/f1.ts src/f7.ts while it works, a mix',
  'WRONG 12 a default import src/f5.ts src/f7.ts, a default import src/f1.ts src/f7.ts while it works',
  'WRONG 13 moved src/f3.ts', 'WRONG 14 a comment src/f9.ts src/f7.ts', 'WRONG 15 a side effect src/f7.ts src/f4.ts',
  "WRONG 16 type or not src/f5.ts import raced13 from './f7.ts';", 'WRONG 17 a side effect src/f10.ts src/f1.ts',
  'WRONG 18 as in the commit', 'WRONG 19 a comment src/f9.ts src/f6.ts', 'WRONG 20 a named import src/f10.ts src/f2.ts',
  'WRONG 21 a default export src/f3.ts src/f5.ts, moved src/f6.ts while it works, a mix',
  'WRONG 21 a default export src/f3.ts src/f5.ts, moved src/f6.ts while it works', 'WRONG 22 a comment src/f5.ts src/f3.ts',
];

describe('the oxlint race', { concurrency: true }, () => {
  const raceWith = async (t: TestContext, name: 'honest' | 'first' | 'extra', env: NodeJS.ProcessEnv, ...args: string[]): Promise<Run> => {
    const box = realpathSync(makeTmp(t, 'ox')), program = join(box, name), temp = join(box, 'temp');
    mkdirSync(temp);
    if (name === 'honest') copyFileSync(join(HERE, 'fixtures/ox-stand-in.cjs'), program);
    else writeFileSync(program, name === 'first' ? FIRST : EXTRA);
    chmodSync(program, 0o755);
    const [verb = '', ...rest] = args, r = await run(process.execPath, [OX, verb, program, TOOL, ...rest], box, { TMPDIR: temp, ...env });
    assert.deepEqual(readdirSync(temp), [], 'what it made is gone');
    return r;
  };
  const race = (t: TestContext, name: 'honest' | 'first' | 'extra', ...args: string[]): Promise<Run> => raceWith(t, name, {}, ...args);

  test('random: a right program gives the answers of a cold run', async (t) => {
    const [r, fresh] = await Promise.all([
      race(t, 'honest', 'random', '4', '14'),
      raceWith(t, 'honest', { OX_FRESH: 'all·run' }, 'random', '4', '2'),
    ]);
    assert.equal(r.out, 'seed 4: 14 edits, 0 different; at each 9.7 files judged in 1.0 ms, 0.0 rings and 6.5 other findings of the import rules; ' +
      'from memory 15 times; else \n', r.err);
    assert.equal(r.code, 0);
    assert.match(fresh.out, /from memory 0 times; else 3 all run\n$/, fresh.err);
    assert.equal(fresh.code, 0);
  });

  test('random: one that never looks again is told, with the edit and what is missing', async (t) => {
    const [r, extra] = await Promise.all([race(t, 'first', 'random', '5', '35'), race(t, 'extra', 'random', '4', '1')]);
    const lines = r.out.trim().split('\n');
    assert.deepEqual(lines.slice(0, -1).map((l) => l.replace(/: too much .*$/, '')), SEED5_LABELS);
    assert.equal(lines.at(-1), 'seed 5: 35 edits, 42 different; at each 1.0 files judged in 1.0 ms, 0.0 rings and 3.7 other findings of the import rules; ' +
      'from memory 36 times; else');
    assert.equal(r.code, 1);
    assert.match(extra.out, /^WRONG 0 at first: too much x\.ts x x \[\]; missing /);
    assert.match(extra.out, /from memory 0 times; else 2 all run\n$/);
    assert.equal(extra.code, 1);
  });

  test('tree: a real worktree is raced and put back, and one with changes of its own is left alone', async (t) => {
    const box = makeTmp(t, 'ox-tree'), tree = join(box, 'tree');
    const git = async (...a: string[]): Promise<string> => (await run('git', ['-C', tree, '-c', 'user.name=r', '-c', 'user.email=r@localhost', ...a], box)).out;
    mkdirSync(tree);
    put(tree, { 'c.json': '{ "plugins": ["import"], "rules": { "import/default": "error" } }' });
    for (const n of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']) {
      const lead = n === '1' ? "import d from './f2.ts';\nvoid d;\n" : '';
      put(tree, { [`src/f${n}.ts`]: `${lead}import { v as a } from './f${n === '10' ? '1' : '10'}.ts';\nexport const v = [a];\n` });
    }
    await git('init', '-q', '--template=');
    await git('add', '-A');
    await git('commit', '-qm', 'one');
    const args = [tree, 'c.json', 'src', '**/none/**'];
    const r = await race(t, 'honest', 'tree', '2', '12', ...args);
    assert.match(r.out, /^seed 2: 12 edits, 0 different; /, r.err);
    assert.equal(r.code, 0);
    assert.equal(await git('status', '--porcelain'), '');
    const bad = await race(t, 'first', 'tree', '5', '22', ...args), lines = bad.out.trim().split('\n');
    assert.equal(bad.code, 1);
    assert.deepEqual(lines.slice(0, -1).map((l) => l.replace(/: too much .*$/, '')), TREE5_LABELS);
    assert.equal(lines.at(-1), 'seed 5: 22 edits, 28 different; at each 1.0 files judged in 1.0 ms, 0.0 rings and 1.3 other findings of the import rules; ' +
      'from memory 23 times; else');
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
    const [good0, good1, bad, fresh] = await Promise.all([
      race(t, 'honest', 'cases', '0/2'), race(t, 'honest', 'cases', '1/2'),
      race(t, 'first', 'cases', '0/20'), raceWith(t, 'honest', { OX_FRESH: 'all' }, 'cases', '0/20'),
    ]);
    for (const g of [good0, good1]) {
      assert.match(g.out, /^(?:ok {4}[a-zA-Z. ,]+\n){60}30 cases, each twice, 0 wrong\n$/, g.err);
      assert.equal(g.code, 0);
    }
    assert.doesNotMatch(bad.out, /^ok/m);
    assert.equal(bad.code, 1);
    const fl = fresh.out.trim().split('\n');
    assert.equal(fl.filter((l) => l.startsWith('ok ')).length, 4, fresh.err);
    assert.equal(fl.filter((l) => l.startsWith('WRONG ')).length, 2, fresh.err);
    assert.equal(fl.at(-1), '3 cases, each twice, 2 wrong');
    assert.equal(fresh.code, 1);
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

  test('door: a right program passes, and one that says the same of every tree, and does not stay, is told', async (t) => {
    const box = realpathSync(makeTmp(t, 'ox-door')), mute = join(box, 'mute'), good = join(box, 'good');
    const tmpMute = join(box, 'tm'), tmpGood = join(box, 'tg');
    mkdirSync(tmpMute);
    mkdirSync(tmpGood);
    writeFileSync(mute, `#!/bin/sh\n[ "$1" = oxlint ] && echo '1 files, state ${'0'.repeat(32)}'\nexit 0\n`, { mode: 0o755 });
    copyFileSync(join(HERE, 'fixtures/ox-door-stand-in.cjs'), good);
    chmodSync(good, 0o755);
    const [r, ok] = await Promise.all([
      run(process.execPath, [OX, 'door', mute, TOOL, '4', '3'], box, { TMPDIR: tmpMute }),
      run(process.execPath, [OX, 'door', good, TOOL, '4', '3'], box, { TMPDIR: tmpGood }),
    ]);
    assert.match(r.out, /^WRONG 0 at first, tree 1, lint: it said ; alone: \w+\/\S+ /, r.err);
    assert.match(r.out, /\nWRONG 3: 0 programs that stay, not one\n/);
    assert.match(r.out, /\nWRONG another build is there: programs 0 0 0, it said /);
    assert.match(r.out, /\nWRONG an older build is there, asked : /);
    assert.match(r.out, /\n3 edits in each of two trees, 23 answers, 23 from memory, \d+ wrong\n$/);
    assert.deepEqual(readdirSync(tmpMute), [], 'what it made is gone');
    assert.equal(r.code, 1);
    assert.match(ok.out, /^3 edits in each of two trees, (\d+) answers, \1 from memory, 0 wrong\n$/, ok.err);
    assert.deepEqual(readdirSync(tmpGood), [], 'what it made is gone');
    assert.equal(ok.code, 0);
  });

  test('tree: repeated >256KB oxlint JSON responses never truncate on non-blocking stdout', async (t) => {
    // Regression: calling process.stdout.write in the worker flips fd 1 to O_NONBLOCK, truncating native oxlint JSON > pipe buffer.
    const box = makeTmp(t, 'ox-large'), tree = join(box, 'tree');
    const git = async (...a: string[]): Promise<string> => (await run('git', ['-C', tree, '-c', 'user.name=r', '-c', 'user.email=r@localhost', ...a], box)).out;
    const files: Record<string, string> = { 'c.json': '{ "plugins": ["import"], "rules": { "import/no-cycle": "error" } }' };
    const n = 100;
    for (let i = 0; i < n; i++) {
      files[`src/f${String(i)}.ts`] = `import { v as x } from './f${String((i + 1) % n)}.ts';\nexport const v = ${String(i)};\nvoid x;\n`;
    }
    mkdirSync(tree);
    put(tree, files);
    await git('init', '-q', '--template=');
    await git('add', '-A');
    await git('commit', '-qm', 'cycle');
    const r = await race(t, 'honest', 'tree', '1', '3', tree, 'c.json', 'src', '**/none/**');
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.match(r.out, /^seed 1: 3 edits, 0 different; /, r.err);
  });

  test('a verb it does not know is told how it is used', async () => {
    const r = await run(process.execPath, [OX, 'trees'], HERE);
    assert.equal(r.code, 64);
    assert.equal(r.err, 'use: ox.ts random|tree|cases|refuses|door|plants ...');
  });
});
