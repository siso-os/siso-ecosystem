// The races are the referee, so they are tried too: with a checker that is right they pass, step by step, and one missing error fails them.
// A tiny project; Microsoft's compiler also does the stand-in's checking (fixtures/stand-in.cjs).
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp, put } from '../../../../test-support/harness.ts';
import { compiler, errorsIn, live, needed, run } from './race.api.ts';
import type { Run } from './race.api.ts';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url)), HERE = join(ROOT, 'packages/lint/live-types/race');
const DOOR = join(ROOT, 'packages/lint/live-types/race/door.ts'), RANDOM = join(ROOT, 'packages/lint/live-types/race/random.ts');
const NAMES = join(ROOT, 'packages/lint/live-types/race/names.ts');
const MS = join(ROOT, `node_modules/@typescript/typescript-${process.platform}-${process.arch}/lib/tsc`);

type Name = 'honest' | 'liar' | 'mixer';
/** The tree, clean as it stands; each option the races take away shows as an error. */
function world(t: TestContext, name: Name): { program: string; tree: string } {
  const box = realpathSync(makeTmp(t, 'race')), tree = join(box, 'tree'), program = join(box, name);
  mkdirSync(tree);
  copyFileSync(join(HERE, 'fixtures/stand-in.cjs'), program);
  chmodSync(program, 0o755);
  writeFileSync(join(box, 'tsc'), MS);
  put(tree, {
    'tsconfig.json': `{
  "compilerOptions": { "target": "es2023", "module": "nodenext", "types": [], "noEmit": true, "allowImportingTsExtensions": true,
    "singleThreaded": true,
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "lib": ["es5", "es2015.core", "es2023.array"],
    "noUnusedLocals": true
  },
  "include": ["**/*.ts"],
  "exclude": ["node_modules"]
}\n`,
    'package.json': '{ "type": "module" }\n',
    'bin/seen.d.ts': 'declare const seenByAll: number;\n',
    'src/one.ts': `export interface One { readonly name: string; count?: number; }

export function one(n: number): One {
  return { name: String(n + seenByAll) };
}
`,
    'src/two.ts': `import { one, type One } from './one.ts';

export const all: One[] = [one(10)];
// @ts-expect-error -- noUncheckedIndexedAccess
export const first: One = all[0];
// @ts-expect-error -- strict
export const none: One = null;
export const last = all.toSorted();
`,
  });
  return { program, tree };
}
const race = async (script: string, t: TestContext, name: Name, ...more: string[]): Promise<Run> => {
  const { program, tree } = world(t, name), temp = join(tree, '../temp');
  mkdirSync(temp);
  const r = await run(process.execPath, [script, program, tree, ...more], tree, { MS, TMPDIR: temp });
  assert.deepEqual(readdirSync(temp), [], 'what it made is gone');
  return r;
};

const STEPS = `
ok  from zero: exit 0, 0 errors
ok  nothing changed: exit 0, 0 errors
ok  a new folder, with an import of a file that is not there: exit 2, 1 errors
ok  that file comes: exit 2, 1 errors
ok  it is mended: exit 0, 0 errors
ok  asked a moment later: exit 0, 0 errors
ok  it is renamed: exit 2, 1 errors
ok  it comes back by a rename, as editors save: exit 0, 0 errors
ok  a declaration file of the same name beside it: exit 0, 0 errors
ok  only the declaration file is left: exit 2, 1 errors
ok  the folder goes: exit 0, 0 errors
ok  a file that adds to a global type: exit 0, 0 errors
ok  and it goes: exit 0, 0 errors
ok  a script, which every file can see: exit 2, 2 errors
ok  a package.json that makes a folder CommonJS: exit 2, 2 errors
ok  that package.json changes: exit 2, 1 errors
ok  looser options in the config: exit 2, 1 errors
ok  strict goes: exit 2, 1 errors
ok  an older lib: exit 2, 1 errors
ok  fewer files in the config: exit 2, 1 errors
ok  declarations: exit 75 | live-types: the config
ok  an unknown option: exit 75 | live-types: the config
ok  half a config: exit 75 | live-types: the config has errors
ok  the config as it was: exit 0, 0 errors
ok  the same config written again: exit 0, 0 errors
ok  60 files at once: exit 2, 9 errors
ok  and gone: exit 0, 0 errors
ok  8 ask at once: exits 2 2 2 2 2 2 2 2
    running
ok  a folder without a project: exit 75 | live-types: no config
ok  it is killed
ok  after it was killed: exit 0, 0 errors
ok  it stops when told
ok  5 ask at once with none running: 1 resident program
ok  above its memory limit it ends: exit 0
ok  and is not loaded again for that project: exit 75 | live-types: too big
ok  when nobody asks it ends: exit 0
ok  when the machine has no memory left it ends: exit 0
ok  it does not start on a machine without room: exit 75 | live-types: no room
all ok
`.trim().split('\n');

/** How often the race asked the stand-in each kind of question. One too many or too few is another race. */
function questions(program: string): Record<string, number> {
  const count: Record<string, number> = {};
  for (const q of readFileSync(join(program, '../asked'), 'utf8').trim().split('\n')) count[q] = (count[q] ?? 0) + 1;
  return count;
}
const ASKED = { at: 55, errors: 72, edit: 33, drop: 4, quit: 1 };

/** The door's steps when there is a second tree, which has an error of its own at rest. */
const BOTH = `
ok  two trees: tree 1: exit 0, 0 errors
ok  two trees: tree 2: exit 2, 1 errors
ok  the same path, other text: tree 1: exit 2, 1 errors
ok  the same path, other text: tree 2: exit 2, 1 errors
ok  12 ask at once, half in each tree
ok  the texts change places: tree 1: exit 0, 0 errors
ok  the texts change places: tree 2: exit 2, 2 errors
ok  60 files at once in each, as a branch switch writes them: tree 1: exit 2, 7 errors
ok  60 files at once in each, as a branch switch writes them: tree 2: exit 2, 11 errors
ok  a tree is removed while it is asked, and never gets the answer of tree 1
ok  the other tree goes on: exit 2, 7 errors
ok  it comes back: tree 1: exit 2, 7 errors
ok  it comes back: tree 2: exit 2, 11 errors
ok  and all of it goes: tree 1: exit 0, 0 errors
ok  and all of it goes: tree 2: exit 2, 1 errors
ok  all in one program
`.trim().split('\n');
/** And when the machine is short of memory: both trees are still answered, and only the last one is kept. */
const PRESSED = `
ok  on a machine short of memory: tree 1: exit 0, 0 errors
ok  on a machine short of memory: tree 2: exit 2, 1 errors
ok  and asked again: tree 1: exit 0, 0 errors
ok  and asked again: tree 2: exit 2, 1 errors
ok  a moment later it holds only the last one: 0
`.trim().split('\n');
/** Seed 3 on the two trees: the tree, its errors after the edit, and the edit. */
const ROWS = `
tree 3 export taken away: src/one.ts
tree-2 1 type: optional member added: src/one.ts
tree 1 signature: parameter added: src/one.ts
tree 1 export renamed: src/one.ts
tree-2 0 branch switch
tree-2 1 import: added: src/one.ts
tree 0 forgotten and asked again
tree-2 1 forgotten and asked again
tree-2 1 export added: src/one.ts
tree 1 signature: parameter added: src/one.ts
tree 1 signature: parameter added: src/one.ts
tree-2 0 export added: src/one.ts
tree-2 1 branch switch
tree 1 file created: src/live-new-519711.ts
tree-2 1 forgotten and asked again
tree 1 branch switch
tree 1 file created: src/live-new-573624.ts
tree-2 0 branch switch
tree 2 inferred: value changed: src/two.ts
tree-2 0 forgotten and asked again
tree-2 1 import: added: src/two.ts
tree 2 export taken away: src/two.ts
tree-2 1 export added: src/three.ts
tree-2 1 branch switch
tree 0 branch switch
`.trim().split('\n');

describe('the races', { concurrency: true }, () => {
  test('door: every step is taken, and a right checker passes', async (t) => {
    const r = await race(DOOR, t, 'honest');
    assert.deepEqual(r.out.trim().split('\n').map((l) => l.replace(/: \d+ ms,/, ':')), STEPS);
    assert.equal(r.code, 0);
  });

  test('door: a checker that leaves out an error fails', async (t) => {
    const r = await race(DOOR, t, 'liar');
    assert.equal(r.code, 1);
    assert.match(r.out, /BAD a new folder, with an import of a file that is not there: \d+ ms, exit 0, 1 errors$/m);
    assert.match(r.out, /\n {2}mine: \n {2}want: live-a\/one\.ts\(1,21\): error TS2307/);
  });

  test('random: the same seed makes the same edits; a right checker passes and one that leaves out an error does not', async (t) => {
    let asked: Record<string, number> = {};
    const go = async (name: Name): Promise<Run> => {
      const { program, tree } = world(t, name), r = await run(process.execPath, [RANDOM, program, tree, '7', '12'], tree, { MS });
      if (name === 'honest') asked = questions(program);
      return r;
    };
    const [right, wrong] = await Promise.all([go('honest'), go('liar')]);
    assert.equal(right.code, 0, right.out + right.err);
    assert.match(right.out, /^ready\n(?:\{"kind":"[^"]+","file":"[^"]+","errors":\d+,"same":true,"line":"done 1\.5 ms"\}\n){12}seed 7: /);
    assert.match(right.out, /\nseed 7: 12 edits, \d+ with errors, 0 different; median 1\.5 ms, p90 1\.5, slowest 1\.5\n$/);
    assert.deepEqual(asked, { at: 1, errors: 21, edit: 22, quit: 1 });
    assert.equal(wrong.code, 1);
    const kinds = (r: Run): string[] => [...r.out.matchAll(/"kind":"([^"]+)","file":"([^"]+)","errors":(\d+)/g)].map((m) => m.slice(1).join(' '));
    assert.deepEqual(kinds(wrong), kinds(right));
    const broken = kinds(right).filter((k) => !k.endsWith(' 0')).length;
    assert.ok(broken > 2, String(broken));
    assert.equal([...wrong.out.matchAll(/"same":false,"line":"done 1\.5 ms","extra":\[\],"lost":\["/g)].length, broken);
  });

  test('names: a right checker passes every small tree, and a missing error is seen in each that has one', async (t) => {
    const [right, wrong] = await Promise.all([race(NAMES, t, 'honest'), race(NAMES, t, 'liar')]);
    const rows = right.out.trim().split('\n'), last = rows.pop();
    assert.equal(right.code, 0, right.out + right.err);
    assert.equal(last, '0 different of 23 answers');
    assert.ok(rows.every((l) => /^ok  [a-z ]+, edit \d+: \d+ errors$/.test(l)), right.out);
    const broken = rows.filter((l) => !l.endsWith(': 0 errors')).length;
    assert.equal(broken, 19);
    assert.equal(wrong.code, 1);
    assert.equal(wrong.out.trim().split('\n').at(-1), `${broken} different of 23 answers`);
  });

  /** A second worktree of the same repo, one commit behind: a function gives back something else. */
  const twoTrees = async (t: TestContext, name: Name): Promise<{ program: string; tree: string; second: string }> => {
    const { program, tree } = world(t, name), second = `${tree}-2`;
    const git = async (...args: string[]): Promise<void> => {
      const r = await run('git', ['-C', tree, '-c', 'user.name=race', '-c', 'user.email=race@localhost', ...args], tree);
      assert.equal(r.code, 0, r.err);
    };
    put(tree, { 'src/old.ts': "export const old: number = 'gone in the next commit';\n" });
    await git('init', '-q');
    await git('add', '.');
    await git('commit', '-qm', 'one');
    rmSync(join(tree, 'src/old.ts'));
    put(tree, { 'src/three.ts': "import { last } from './two.ts';\nexport const three: number = last.length;\n" });
    await git('add', '.');
    await git('commit', '-qm', 'two');
    await git('worktree', 'add', '-q', '--detach', second, 'HEAD~1');
    return { program, tree, second };
  };

  test('two trees: a right checker passes, and one that gives a tree the answer of the other does not', async (t) => {
    const door = async (name: Name): Promise<Run> => {
      const { program, tree, second } = await twoTrees(t, name);
      return run(process.execPath, [DOOR, program, tree, second], tree, { MS });
    };
    let asked: Record<string, number> = {};
    const random = async (name: Name): Promise<Run> => {
      const { program, tree, second } = await twoTrees(t, name);
      const r = await run(process.execPath, [RANDOM, program, `${tree},${second}`, '3', '25'], tree, { MS });
      if (name === 'honest') asked = questions(program);
      return r;
    };
    const [door1, door2, random1, random2] = await Promise.all([door('honest'), door('mixer'), random('honest'), random('mixer')]);
    assert.equal(door1.code, 0, door1.out + door1.err);
    const steps = door1.out.trim().split('\n').map((l) => l.replace(/: \d+ ms,/, ':').replace(/(answer of tree 1): exit .*/, '$1'));
    const from = STEPS.indexOf('ok  it is killed'), stopped = STEPS.indexOf('ok  it stops when told') + 1;
    assert.deepEqual(steps, [...STEPS.slice(0, from), ...BOTH, ...STEPS.slice(from, stopped), ...PRESSED, ...STEPS.slice(stopped)]);
    assert.equal(door2.code, 1);
    assert.match(door2.out, /BAD the same path, other text: tree 2/);
    assert.match(door2.out, /BAD 12 ask at once/);
    assert.equal(random1.code, 0, random1.out + random1.err);
    const rows = [...random1.out.matchAll(/"kind":"([^"]+)","tree":"([^"]+)"(?:,"file":"([^"]+)")?(?:,"files":2)?,"errors":(\d+),"same":true/g)];
    assert.deepEqual(rows.map(([, kind = '', tree = '', file, errors = '']) => `${tree} ${errors} ${kind}${file === undefined ? '' : `: ${file}`}`), ROWS);
    assert.match(random1.out, /\nseed 3: 25 edits, 20 with errors, 0 different of 54 answers from 2 trees; /);
    assert.deepEqual(asked, ASKED);
    assert.equal(random2.code, 1);
    assert.match(random2.out, /"kind":"another tree changed its answer"/);
  });
});

test('an error with its indented lines is one error, and lines before the first are nothing', async (t) => {
  assert.deepEqual(errorsIn("  x\nb.ts(1,1): error TS2: two\n  more\n    still\na.ts(1,1): error TS1: one\nFound 2 errors\n"),
    ['a.ts(1,1): error TS1: one', 'b.ts(1,1): error TS2: two\n  more\n    still']);
  assert.throws(() => needed('LIVE_NOT_SET'), /set LIVE_NOT_SET/);
  assert.equal(needed('PATH'), process.env['PATH']);
  await assert.rejects(run('/no/such/program', [], HERE), /ENOENT/);
  const r = await compiler(process.execPath, HERE, []);
  assert.match(r.err, /--noEmit/);
  assert.equal((await run(process.execPath, ['-p', 'process.cwd()'], HERE)).out.trim(), HERE);
  const box = realpathSync(makeTmp(t, 'dead-live')), quitter = join(box, 'quit');
  writeFileSync(quitter, '#!/bin/sh\nexit 0\n');
  chmodSync(quitter, 0o755);
  await assert.rejects(live(quitter, box).line(), /the live checker ended/);
});
