// lint.rs against ast-grep run cold on the same bytes, the way a check runs it today: the files by name, and the folders.
//   node lint.ts cases <program> <ast-grep> [<saves>]                  what must never be called clean, one case each, in small trees
//   node lint.ts random <program> <ast-grep> <tree>,<tree> <seed> <edits>  random edits of real worktrees; a row each, exit 1 when an answer differed
//   node lint.ts door <siso types' program> <ast-grep>                 the whole program: its command, types beside it, two worktrees, a kill
//   node lint.ts plants <build folder> <ast-grep> <share, as 0/4> [<saves>]  each mistake planted in lint.rs has to fail `cases`
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { field, mapBounded, parseJson, writeFileWhole } from '../../../contract/contract.api.ts';
import { errorsIn, run } from './race.api.ts';
import type { Run } from './race.api.ts';
import { clear, end, removeIn, residentsOf, throwaway } from './throwaway.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url)),
  ROOTS = 'packages,bin,test',
  SAVES = 150,
  CODE = /\.(?:(?:m|c)?[jt]sx?|x?html?)$/;
const [verb = '', program = '', grep = '', ...rest] = process.argv.slice(2);
const BAD = 'export function f() { try { g(); } catch {} }\n',
  FINE = 'export const a = 1;\n';
/** A page's script is judged too. */
const inside = (file: string, code: string): string => (file.endsWith('html') ? `<script lang="ts">${code}</script>\n` : code);
const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
function nth<T>(all: readonly T[], i: number): T {
  const one = all[i];
  if (one === undefined) throw new Error(`there is no number ${String(i)}`);
  return one;
}
const git = (root: string, ...a: string[]): string =>
  execFileSync('git', ['-C', root, '-c', 'user.name=r', '-c', 'user.email=r@localhost', ...a], { encoding: 'utf8', maxBuffer: 1 << 28 });

interface Reply {
  readonly us: number;
  readonly judged: number;
  readonly word: string;
  readonly files: readonly string[];
  readonly text: string;
}
interface Live {
  readonly ask: (tree: number) => Promise<Reply>;
  readonly tell: (what: 'hear' | 'drop', tree: number) => void;
  readonly cpu: () => number;
  readonly quit: () => void;
}
function live(tool: string, trees: readonly string[], bin = program): Live {
  const p = spawn(bin, [tool, 'sgconfig.yml', ROOTS, 'fixtures', ...trees], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waits: ((line: string) => void)[][] = trees.map(() => []);
  let have = '';
  p.stdout.setEncoding('utf8').on('data', (d: string) => {
    const lines = (have + d).split('\n');
    have = lines.pop() ?? '';
    for (const line of lines) {
      const at = line.indexOf(' ');
      waits[Number(line.slice(0, at))]?.shift()?.(line.slice(at + 1));
    }
  });
  p.on('exit', () => {
    for (const w of waits.flat()) w('0 0 ended');
  });
  return {
    ask: async (tree) => {
      const line = await new Promise<string>((ok) => {
        waits[tree]?.push(ok);
        p.stdin.write(`ask ${String(tree)}\n`);
      });
      const [us = '', judged = '', word = '', ...more] = line.split(' ');
      return { us: Number(us), judged: Number(judged), word, files: word === 'found' ? more : [], text: more.join(' ') };
    },
    tell: (what, tree) => {
      p.stdin.write(`${what} ${String(tree)}\n`);
    },
    // Linux: its own ticks and those of the tools it ran, a hundredth of a second each.
    cpu: () => {
      const stat = `/proc/${String(p.pid)}/stat`, text = existsSync(stat) ? readFileSync(stat, 'utf8') : '';
      const spent = text.split(') ').at(1)?.split(' ').slice(11, 15);
      return (spent?.reduce((a, b) => a + Number(b), 0) ?? Number.NaN) / 100;
    },
    quit: () => {
      p.stdin.end();
    },
  };
}

/** The files that a cold ast-grep names: each file git knows of, by name, and what it finds in the folders by itself. */
async function cold(root: string): Promise<string[]> {
  const listed = await run('git', ['-C', root, 'ls-files', '-z', '-co', '--exclude-standard'], root);
  const mine = (f: string): boolean => CODE.test(f) && ROOTS.split(',').some((r) => f.startsWith(`${r}/`)) && !/(?:^|\/)fixtures\//.test(f);
  const names = [...new Set(listed.out.split('\0'))].filter((f) => mine(f) && existsSync(join(root, f)));
  const found = new Set<string>(), roots = ROOTS.split(',').filter((r) => existsSync(join(root, r)));
  if (listed.code !== 0 || roots.length === 0) throw new Error(`nothing to compare with in ${root}: ${listed.err}`);
  const scan = async (more: readonly string[]): Promise<void> => {
    const r = await run(grep, ['scan', '--config', 'sgconfig.yml', '--globs', '!**/fixtures/**', '--json=stream', ...more], root);
    if (r.code !== 0 && r.code !== 1) throw new Error(`ast-grep: ${String(r.code)} ${r.err}`);
    for (const line of r.out.split('\n').filter(Boolean)) {
      const m = parseJson(line);
      if (field(m, 'severity') === 'error') found.add(String(field(m, 'file')));
    }
  };
  // The folders go with the first of the names: asked together they are both judged.
  const parts = Array.from({ length: Math.ceil(names.length / 1000) || 1 }, (_, i) => names.slice(i * 1000, i * 1000 + 1000));
  await mapBounded(parts, 2, (part, i) => scan(i === 0 ? [...part, ...roots] : part));
  return [...found].toSorted();
}
const equal = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const right = (r: Reply, want: readonly string[]): boolean => (r.word === 'clean' ? want.length === 0 : r.word === 'found' && equal(r.files, want));

// ---------- cases ----------

const RULE = (id: string, more = ''): string =>
  `id: ${id}\nlanguage: typescript\nseverity: error\nmessage: m\n${more}rule:\n  pattern: 'try { $$$A } catch {}'\n`;
const IGNORES = 'ignores:\n  - "**/*.test.ts"\n';
interface Box {
  /** The folder that is ours, and the only one that is ever deleted. The tree, the tool and a second tree are in it. */
  readonly top: string;
  readonly root: string;
  readonly put: (f: string, text: string | Uint8Array) => void;
  readonly drop: (f: string) => void;
  readonly hook: (when: 'before' | 'after', sh: string) => void;
  readonly tool: string;
  readonly real: string;
}

/** The tree that each case gets a copy of: a repo is made once, which takes git three programs. */
function plain(): string {
  const root = throwaway('lint-race-'), put = (f: string, text: string): void => {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  };
  put('sgconfig.yml', 'ruleDirs:\n  - rules\n');
  put('rules/no-empty-catch.yml', RULE('no-empty-catch', IGNORES));
  put('.gitignore', 'node_modules/\n.out/\nmade/\n');
  put('packages/a/one.ts', FINE);
  put('packages/a/two.ts', 'export const b = 2;\n');
  put('packages/b/deep/three.tsx', FINE);
  git(root, 'init', '-q', '--template=');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'x');
  process.on('exit', () => { clear(root); });
  return root;
}
let made = '';
function box(name = 'tree'): Box {
  if (made === '') made = plain();
  const top = throwaway('lint-race-'),
    root = join(top, name),
    tool = join(top, 'tool');
  const put = (f: string, text: string | Uint8Array): void => {
    const file = join(root, f);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  mkdirSync(dirname(root), { recursive: true });
  cpSync(made, root, { recursive: true });
  // ast-grep, with something that happens once just before it opens the files, or just after.
  const once = (when: string): string => `if [ -f "${top}/${when}" ]; then mv "${top}/${when}" "${top}/now"; . "${top}/now"; fi`;
  const real = `#!/bin/sh\n${once('before')}\n"${grep}" "$@"\nc=$?\n${once('after')}\nexit $c\n`;
  writeFileSync(tool, real, { mode: 0o755 });
  return {
    top,
    root,
    put,
    tool,
    real,
    drop: (f) => {
      removeIn(root, f);
    },
    hook: (when, sh) => {
      writeFileSync(join(top, when), `cd "${root}"\n${sh}\n`);
    },
  };
}

type Check = (l: Live, b: Box, is: (word: string, what: string) => Promise<void>, go: (i: number) => boolean) => Promise<void>;
/** Each starts from a clean tree that was asked once. `is` asks, wants that word, and compares with a cold run where the old way has an answer. */
const CASES: Readonly<Record<string, Check>> = {
  'an edit, and back': async (_l, b, is) => {
    b.put('packages/a/one.ts', BAD);
    await is('found', 'edit');
    b.put('packages/a/one.ts', FINE);
    await is('clean', 'back');
    b.put('packages/a/one.ts', BAD);
    await is('found', 'again');
  },
  'a new file, a gone one, a moved one': async (_l, b, is) => {
    b.put('packages/a/new.ts', BAD);
    await is('found', 'new');
    b.drop('packages/a/new.ts');
    await is('clean', 'gone');
    b.put('packages/c/x/y/new.ts', BAD);
    await is('found', 'in new folders');
    renameSync(join(b.root, 'packages/c'), join(b.root, 'packages/b/c'));
    await is('found', 'folder moved');
    renameSync(join(b.root, 'packages/b/c/x/y/new.ts'), join(b.root, 'packages/b/c/x/y/new.test.ts'));
    await is('clean', 'to a name that the rule leaves out');
    renameSync(join(b.root, 'packages/b/c/x/y/new.test.ts'), join(b.root, 'packages/b/c/x/y/new.ts'));
    await is('found', 'and back');
  },
  'a script in a page': async (_l, b, is) => {
    b.put('packages/a/page.html', inside('.html', FINE));
    await is('clean', 'fine');
    b.put('packages/a/page.html', inside('.html', BAD));
    await is('found', 'wrong');
    b.drop('packages/a/page.html');
    b.put('packages/a/page.htm', inside('.html', BAD));
    await is('found', '.htm');
  },
  'a link that points elsewhere': async (_l, b, is) => {
    b.put('else/bad.ts', FINE);
    b.put('else/fine.ts', FINE);
    symlinkSync('../../else/fine.ts', join(b.root, 'packages/a/link.ts'));
    await is('clean', 'link');
    unlinkSync(join(b.root, 'packages/a/link.ts'));
    b.put('else/bad.ts', BAD);
    symlinkSync('../../else/bad.ts', join(b.root, 'packages/a/link.ts'));
    await is('found', 'points elsewhere');
    b.put('else/bad.ts', FINE);
    await is('clean', 'its file mended');
    b.put('else/bad.ts', BAD);
    await is('found', 'its file broken');
    b.drop('else/bad.ts');
    await is('clean', 'leads nowhere');
    b.put('else/bad.ts', BAD);
    await is('found', 'leads somewhere again');
  },
  'the ignore list': async (_l, b, is) => {
    b.put('packages/a/fixtures/bad.ts', BAD);
    await is('clean', 'fixtures');
    renameSync(join(b.root, 'packages/a/fixtures'), join(b.root, 'packages/a/no-fixtures'));
    await is('found', 'no longer ignored');
    renameSync(join(b.root, 'packages/a/no-fixtures'), join(b.root, 'packages/a/fixtures'));
    await is('clean', 'ignored again');
    b.put('packages/a/.hid/bad.ts', BAD);
    await is('found', 'hidden: a walk leaves it out, by name it is judged');
    b.drop('packages/a/.hid');
    b.put('packages/a/made/bad.ts', BAD);
    await is('found*', 'git ignores it, by name it is judged');
    b.drop('packages/a/made');
    b.put('packages/a/node_modules/bad.ts', BAD);
    await is('clean', 'git ignores it, never judged');
    git(b.root, 'add', '-f', 'packages/a/node_modules/bad.ts');
    await is('cannot', 'git holds it');
  },
  'git no longer ignores a folder that is left out': async (_l, b, is) => {
    b.put('packages/.out/bad.ts', BAD);
    await is('clean', 'ignored');
    b.put('.gitignore', 'node_modules/\n');
    await is('cannot', 'not ignored');
  },
  'the rules: one changed, a new one, one gone, the config': async (_l, b, is) => {
    b.put('packages/a/x.test.ts', BAD);
    await is('clean', 'left out by the rule');
    b.put('rules/no-empty-catch.yml', RULE('no-empty-catch'));
    await is('found', 'a rule changed');
    b.put('rules/no-empty-catch.yml', RULE('no-empty-catch', IGNORES));
    await is('clean', 'back');
    b.put('rules/more/two.yml', RULE('two'));
    await is('found', 'a new rule in a new folder');
    b.drop('rules/more');
    await is('clean', 'rule gone');
    b.put('other/two.yml', RULE('two'));
    b.put('sgconfig.yml', 'ruleDirs:\n  - rules\n  - other\n');
    await is('found', 'the config names more');
    b.put(
      'sgconfig.yml',
      'ruleDirs:\n  - rules\nlanguageInjections:\n  - hostLanguage: js\n    rule:\n      pattern: css`$CONTENT`\n    injected: css\n',
    );
    await is('cannot', 'a word nobody knows');
    b.put('sgconfig.yml', 'ruleDirs:\n  - rules\nlanguageGlobs:\n  typescript: ["*.js", "*.mjs"]\n');
    await is('clean', 'endings that are judged');
    b.put('packages/a/odd.foo', BAD);
    b.put('sgconfig.yml', 'ruleDirs:\n  - rules\nlanguageGlobs:\n  typescript: ["*.js", "*.foo"]\n');
    await is('cannot', 'an ending that is not');
  },
  'a rule that only hints fails no check': async (_l, b, is) => {
    b.put('packages/a/one.ts', BAD);
    b.put('rules/no-empty-catch.yml', RULE('no-empty-catch').replace('severity: error', 'severity: warning'));
    await is('clean', 'a warning');
    b.put('rules/no-empty-catch.yml', RULE('no-empty-catch'));
    await is('found', 'an error');
    b.put('packages/a/one.ts', `// ast-grep-ignore: no-empty-catch\n${BAD}`);
    await is('clean', 'let through');
    b.put('rules/no-empty-catch.yml', RULE('another'));
    await is('found', 'let through for a rule that is gone');
    b.drop('rules/no-empty-catch.yml');
    b.put('rules/x.yml', RULE('x').replace('catch', 'finally'));
    await is('clean', 'a comment that nothing needs');
  },
  'the tool itself is another': async (_l, b, is) => {
    b.put('packages/a/one.ts', BAD);
    writeFileSync(
      b.tool,
      '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\necho "sg: summary|file: scannedFileCount=$(($# - 1)),skippedFileCount=0" >&2\n',
    );
    await is('clean*', 'one that finds nothing');
    writeFileSync(b.tool, b.real);
    await is('found', 'the real one');
  },
  'a tool that dies, or reads less than it was given': async (_l, b, is) => {
    b.put('packages/a/one.ts', BAD);
    writeFileSync(b.tool, '#!/bin/sh\nexit 0\n');
    await is('cannot', 'says nothing');
    writeFileSync(b.tool, '#!/bin/sh\nkill -9 $$\n');
    await is('cannot', 'killed');
    writeFileSync(b.tool, b.real);
    await is('found', 'well again');
    b.put('packages/a/one.ts', FINE);
    b.put('packages/a/shut.ts', BAD);
    chmodSync(join(b.root, 'packages/a/shut.ts'), 0);
    await is('cannot', 'may not be opened');
    chmodSync(join(b.root, 'packages/a/shut.ts'), 0o644);
    await is('found', 'may be opened');
    b.put('packages/a/shut.ts', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(BAD)]));
    await is('cannot', 'no text');
    b.put('packages/a/shut.ts', '');
    await is('clean', 'empty');
  },
  'a folder that could not be read for a while': async (_l, b, is) => {
    const d = join(b.root, 'packages/b/deep');
    chmodSync(d, 0o311);
    b.put('packages/b/deep/late.ts', BAD);
    await is('cannot', 'shut');
    chmodSync(d, 0o755);
    await is('found', 'open again');
  },
  'saved while the tool runs, and put back after': async (_l, b, is) => {
    b.put('packages/a/one.ts', BAD);
    b.hook('before', `printf '${FINE.trim()}\\n' > packages/a/one.ts`);
    b.hook('after', `printf '%s\\n' '${BAD.trim()}' > packages/a/one.ts`);
    await is('found', 'the tool saw other bytes');
  },
  'saved just after the tool read it': async (_l, b, is) => {
    b.put('packages/a/one.ts', 'export const c = 3;\n');
    b.hook('after', `printf '%s\\n' '${BAD.trim()}' > packages/a/one.ts`);
    await is('found', 'late save');
  },
  'another file saved while the tool runs': async (_l, b, is) => {
    b.put('packages/a/one.ts', 'export const c = 4;\n');
    b.hook('after', `printf '%s\\n' '${BAD.trim()}' > packages/a/two.ts; mkdir packages/d; printf 'x' > packages/d/n.txt`);
    await is('found', 'the other file');
  },
  'a rule saved while the tool runs': async (_l, b, is) => {
    b.put('packages/a/x.test.ts', BAD);
    b.hook(
      'after',
      "printf '%s\\n' 'id: no-empty-catch' 'language: typescript' 'severity: error' 'message: m' 'rule:' " +
        "\"  pattern: 'try { \\$\\$\\$A } catch {}'\" > rules/no-empty-catch.yml",
    );
    await is('found', 'the new rule');
  },
  'a rule changed while the tool runs, and put back after': async (_l, b, is) => {
    b.put('packages/a/one.ts', BAD);
    b.hook('before', "cp rules/no-empty-catch.yml ../kept; sed 's/catch/finally/' ../kept > rules/no-empty-catch.yml");
    b.hook('after', 'cat ../kept > rules/no-empty-catch.yml');
    await is('found', 'the tool read other rules');
  },
  'a wrong file that is moved to and fro is never missed': async (l, b, _is, go) => {
    b.put('packages/a/w.ts', BAD);
    const at = ['packages/a/w.ts', 'packages/b/deep/w.ts'].map((f) => join(b.root, f));
    const mover = spawn(
      process.execPath,
      [
        '-e',
        "const f=require('fs'),[,a,b]=process.argv,w=new Int32Array(new SharedArrayBuffer(4));" +
          'for(;;){f.renameSync(a,b);f.renameSync(b,a);Atomics.wait(w,0,0,Math.random()*3);}',
        ...at,
      ],
      { stdio: 'ignore' },
    );
    const seen: string[] = [];
    for (let i = 0; go(i); i++) seen.push((await l.ask(0)).word);
    const ended = new Promise((ok) => {
      mover.on('exit', ok);
    });
    mover.kill('SIGKILL');
    await ended;
    if (seen.includes('clean')) throw new Error(`clean ${String(seen.filter((w) => w === 'clean').length)} of ${String(seen.length)} times`);
  },
  'a lane that is dropped ends its tool': async (l, b) => {
    writeFileSync(b.tool, `#!/bin/sh\necho $$ > "${b.root}/pid"\nexec sleep 30\n`);
    const at = join(b.root, 'pid'), said = l.ask(0).then((r) => r.word);
    // No timer here keeps the race alive: the one that lost just ends with it.
    const starts = async (): Promise<string> => {
      while (!existsSync(at)) await wait(5, '', { ref: false });
      return '';
    };
    const word = await Promise.race([said, starts()]);
    if (word !== '') throw new Error(`it said ${word}, and there was no tool`);
    l.tell('drop', 0);
    const last = await Promise.race([said, wait(5000, 'nothing for 5 s', { ref: false })]),
      pid = Number(readFileSync(at, 'utf8'));
    if (pid <= 1) throw new Error('the tool did not say who it is');
    let runs = true;
    try {
      process.kill(pid, 0);
    } catch {
      runs = false;
    }
    if (runs) end(pid);
    if (last !== 'cannot' || runs) throw new Error(`it said ${last}, and the tool ${runs ? 'still runs' : 'ended'}`);
  },
  'saves of one size, close together': async (l, b, _is, go) => {
    const f = join(b.root, 'packages/a/one.ts'),
      fine = `${'/'.repeat(BAD.length - 1)}\n`;
    let missed = 0;
    writeFileSync(f, fine);
    await l.ask(0);
    writeFileSync(f, BAD);
    await l.ask(0);
    for (let i = 0; go(i); i++) {
      writeFileSync(f, fine);
      const early = l.ask(0);
      await wait(i % 3 === 0 ? 48 + (i % 16) : i % 5);
      writeFileSync(f, BAD);
      const late = l.ask(0);
      await early;
      if ((await late).word !== 'found') missed++;
    }
    if (missed > 0) throw new Error(`missed ${String(missed)} times`);
  },
};

/** `quiet`: a mistake is planted, and one case that fails is enough. `saves`: how often the two cases that wait for a bad moment try. */
async function cases(bin: string, saves: number, quiet = false): Promise<string[]> {
  const failed: string[] = [],
    go = (): boolean => !quiet || failed.length === 0;
  await mapBounded(Object.entries(CASES), 16, async ([name, check]) => {
    if (!go()) return;
    const b = box(),
      l = live(b.tool, [b.root], bin),
      steps: string[] = [];
    try {
      const is = async (word: string, what: string): Promise<void> => {
        if (!go()) return;
        const r = await l.ask(0),
          only = word.endsWith('*');
        if (r.word !== word.replace('*', '')) throw new Error(`${what}: ${r.word} ${r.text}, not ${word}`);
        const want = word === 'cannot' || only ? null : await cold(b.root);
        if (want !== null && !right(r, want)) throw new Error(`${what}: a cold run says ${want.join(' ')}, it said ${r.word} ${r.files.join(' ')}`);
        steps.push(what);
      };
      await is('clean', 'at first');
      await check(l, b, is, (i) => i < saves && go());
      if (!quiet) say(`ok    ${name} | ${steps.join(' | ')}`);
    } catch (e) {
      failed.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      if (!quiet) say(`WRONG ${failed.at(-1) ?? ''}`);
    }
    l.quit();
    clear(b.top);
  });
  if (!go()) return failed;
  // Two worktrees of one repo: the same path with other bytes, in a folder whose own name a rule could match.
  const b = box('core/tree'),
    other = join(b.top, 'second');
  git(b.root, 'worktree', 'add', '-q', other);
  const l = live(b.tool, [b.root, other], bin);
  try {
    const both = async (): Promise<string> => `${(await l.ask(0)).word} ${(await l.ask(1)).word}`;
    const want = async (words: string, what: string): Promise<void> => {
      const got = await both();
      if (got !== words) throw new Error(`${what}: ${got}, not ${words}`);
    };
    b.put('rules/core.yml', RULE('in-core', 'files:\n  - "**/core/**"\n'));
    writeFileSync(join(other, 'rules/core.yml'), RULE('in-core', 'files:\n  - "**/core/**"\n'));
    b.put('packages/a/x.test.ts', BAD);
    writeFileSync(join(other, 'packages/a/x.test.ts'), BAD);
    for (const [i, t] of [b.root, other].entries()) {
      const r = await l.ask(i), cool = await cold(t);
      if (!right(r, cool)) throw new Error(`tree ${String(i)} says ${r.word}, cold ${String(cool.length)}`);
    }
    b.drop('packages/a/x.test.ts');
    rmSync(join(other, 'packages/a/x.test.ts'));
    await want('clean clean', 'at first');
    b.put('packages/a/one.ts', BAD);
    await want('found clean', 'one is wrong');
    writeFileSync(join(other, 'packages/a/one.ts'), BAD);
    b.put('packages/a/one.ts', FINE);
    await want('clean found', 'the texts change places');
    if (!quiet) say('ok    two worktrees');
  } catch (e) {
    failed.push(`two worktrees: ${e instanceof Error ? e.message : String(e)}`);
    if (!quiet) say(`WRONG ${failed.at(-1) ?? ''}`);
  }
  l.quit();
  clear(b.top);
  return failed;
}

// ---------- the whole program ----------

async function door(): Promise<number> {
  const b = box(),
    other = join(b.top, 'second'),
    home = throwaway('live-'),
    runs = join(b.top, 'runs'),
    env = { LIVE_HOME: home, LIVE_MIN_FREE: '0' };
  const config = '{"compilerOptions":{"strict":true,"noEmit":true,"types":[],"module":"esnext","moduleResolution":"bundler"},"include":["packages"]}';
  b.put('tsconfig.json', config);
  git(b.root, 'add', '-A');
  git(b.root, 'commit', '-qm', 'config');
  git(b.root, 'worktree', 'add', '-q', other);
  writeFileSync(b.tool, b.real.replace('#!/bin/sh\n', `#!/bin/sh\necho x >> "${runs}"\n`));
  const ask = (cwd: string, roots = ROOTS.split(',')): Promise<Run> =>
    run(program, ['lint', '--program', b.tool, '--config', 'sgconfig.yml', '--ignore', 'fixtures', ...roots], cwd, env);
  const types = (cwd: string): Promise<Run> => run(program, ['check'], cwd, env),
    tell = async (what: string): Promise<string> => (await run(program, [what], b.root, env)).out;
  const files = (r: Run): string[] => r.out.split('\n').filter(Boolean),
    count = (): number => readFileSync(runs, 'utf8').length,
    bad = 'const s: number = "x";\n';
  let wrong = 0;
  const check = (ok: boolean, line: string): void => {
    if (!ok) wrong++;
    say(`${ok ? 'ok   ' : 'WRONG'} ${line}`);
  };
  const same = async (name: string): Promise<void> => {
    for (const [i, cwd] of [b.root, other].entries()) {
      const want = await cold(cwd),
        r = await ask(cwd),
        ok = want.length === 0 ? r.code === 0 && /^\d+ files, state [0-9a-f]{32}\n$/.test(r.out) : r.code === 2 && equal(files(r), want);
      check(
        ok,
        `${name}, tree ${String(i + 1)}: exit ${String(r.code)}, ${String(want.length)} wrong, ${r.ms.toFixed(0)} ms${ok ? '' : ` | ${r.out}${r.err}`}`,
      );
    }
  };
  await same('from zero');
  b.put('packages/a/one.ts', BAD);
  await same('one is wrong');
  writeFileSync(join(other, 'packages/a/two.ts'), BAD + bad);
  await same('each has its own fault');
  const mixed = await mapBounded(
    Array.from({ length: 16 }, (_, i) => i),
    16,
    async (i) => ({ i, r: await (i % 4 < 2 ? ask : types)(i % 2 ? other : b.root) }),
  );
  check(
    mixed.every(({ i, r }) =>
      i % 4 < 2
        ? r.code === 2 && r.out === `packages/a/${i % 2 ? 'two' : 'one'}.ts\n`
        : r.code === 2 &&
          errorsIn(r.out).length === (i % 2 ? 2 : 1) &&
          errorsIn(r.out).every((e) => e.startsWith(`packages/a/${i % 2 ? 'two' : 'one'}.ts`)),
    ),
    '16 at once: lint and types, each in both trees',
  );
  check((await tell('status')).split('\n').filter((l) => l.includes(': ')).length === 4, 'one program holds all four');
  await wait(1500);
  const before = count();
  b.put('packages/a/heard.ts', `// new\n${BAD}`);
  for (let i = 0; i < 100 && count() === before; i++)
    await wait(50);
  check(count() > before, 'a save is judged before anyone asks');
  await same('and then it is there');
  const pid = await residentsOf(`${program} serve`);
  for (const p of pid) end(p);
  check(pid.length === 1, 'it is killed');
  await same('the next question starts another');
  for (const [name, roots] of [
    ['no folder', []],
    ['one folder in another', ['packages', 'packages/a']],
    ['a folder outside', ['../second']],
  ] as const) {
    const r = await ask(b.root, [...roots]);
    check(r.code === 75 && r.out === '', `${name}: ${r.err}`);
  }
  writeFileSync(b.tool, '#!/bin/sh\nexit 0\n');
  b.put('packages/a/heard.ts', FINE);
  {
    const r = await ask(b.root);
    check(r.code === 75 && r.out === '', `a tool that says nothing: ${r.err}`);
  }
  await tell('stop');
  clear(b.top);
  clear(home);
  return wrong;
}

// ---------- mistakes planted in the code ----------

/** A clock that gives all saves of 20 ms the same time, as some file systems do. */
const COARSE = [
  'let changed = i128::from(m.ctime()) * 1_000_000_000 + i128::from(m.ctime_nsec());',
  'let changed = (i128::from(m.ctime()) * 1_000_000_000 + i128::from(m.ctime_nsec())) / 20_000_000 * 20_000_000;',
] as const;
const ASKS = 'let asks: Vec<Tell> = std::iter::once(first).chain(events.try_iter()).flatten().collect();';
const LOOK = 'let was = lint.judged();\n                let said = lint.ask();';
const HEAR = 'if asks.is_empty() {\n                    lint.hear();\n                    continue;\n                }';
/** A name, then what is replaced by what. */
const PLANTS: readonly (readonly string[])[] = [
  ['no second look after the tool', 'if s != now {\n                continue;', 'if false {\n                continue;'],
  ['the stamp taken at the end', 'if s != now {\n                continue;\n            }', 'let s = now;'],
  ['kept without the path', 'key(&[&rules.to_le_bytes(), name.as_bytes(), &text])', 'key(&[&rules.to_le_bytes(), &text])'],
  ['kept by path alone', 'key(&[&rules.to_le_bytes(), name.as_bytes(), &text])', 'key(&[&rules.to_le_bytes(), name.as_bytes()])'],
  ['kept without the rules', 'h.update(&key(&[name.as_os_str().as_bytes(), &text]).to_le_bytes());', 'let _ = (name, text);'],
  ['the tool is no part of the rules', 'vec![(setup.program.clone(), look(&setup.program)), (setup.config', 'vec![(setup.config'],
  ['a new rule is not looked for', 'parts.push((dir.clone(), look(&dir)));', ''],
  ['rules are not looked at again after the tool', 'if !self.rules.as_ref().is_some_and(Rules::same) {', 'if false {'],
  [
    'a dead tool is clean',
    'Some(clean) => clean,\n                None => {',
    'Some(clean) => clean,\n                None if true => true,\n                None => {',
  ],
  ['how many files it read is not asked', '(all && (code', '((all || true) && (code'],
  ['the answer comes without a last look', 'Ok(false) => {}', 'Ok(false) => return self.say(),'],
  ['a new file is not looked for', 'if s != Some(dir.stamp) || !dir.sure {', 'if s.is_none() {'],
  ['a file is not looked at again', 'is_none_or(|h| h.stamp != s)', 'is_none()'],
  ['a gone file stays', 'self.files.retain(|f, _| there.contains(f));', 'let _ = there;'],
  ['half a list is kept', 'self.dirs.clear();\n', ''],
  ['git is not asked', 'if self.git == Some(seen) {', 'if true {'],
  ['a word in the config that nobody knows', 'if !matches!(name, "ruleDirs"', 'if false && !matches!(name, "ruleDirs"'],
  ['a file just saved counts as settled', ...COARSE, 's.changed + TICK.as_nanos() as i128 <= at', 'at > 0 && s.size < u64::MAX'],
  ['a dropped lane lets its tool run', 'self.stop.store(true, Ordering::Relaxed);', ''],
  [
    'those that wait share an answer from before they came',
    `${ASKS}\n                ${HEAR}\n                ${LOOK}`,
    `${LOOK}\n                std::thread::sleep(Duration::from_millis(20));\n                ${ASKS}`,
  ],
  ['pages are left out', ' || name.ends_with(".html") || name.ends_with(".htm") || name.ends_with(".xhtml")', ''],
  ['other endings in the config are not read', 'if !each.all(', 'if false && !each.all('],
  ['hidden files are left out', 'if SKIPPED.contains(&&*name)', "if name.starts_with('.') || SKIPPED.contains(&&*name)"],
  ['a hint counts as a fault', 'if line.contains("\\"severity\\":\\"error\\"") {', 'if true {'],
  ['a link is not followed', 'std::fs::metadata(path).ok().as_ref().map(stamp)', 'std::fs::symlink_metadata(path).ok().as_ref().map(stamp)'],
  ['the ignore list is not used', 'SKIPPED.contains(&&*name) || self.ignore.iter().any(|i| *i == name)', 'SKIPPED.contains(&&*name)'],
];

const FINE_AS_IT_IS = 'nothing planted',
  COARSE_ONLY = 'a coarse clock alone, which has to pass';
async function plants(work: string, share: string, saves: number): Promise<number> {
  const [mine = 0, of = 1] = share.split('/').map(Number);
  const crate = join(work, 'race/lint'),
    source = join(work, 'crate/src/lint.rs'),
    was = readFileSync(join(HERE, '../crate/src/lint.rs'), 'utf8');
  // All of it: the race's program is built of more than one file.
  cpSync(join(HERE, '../crate/src'), dirname(source), { recursive: true });
  cpSync(join(HERE, 'lint'), crate, { recursive: true });
  let lived = 0;
  const texts = [[FINE_AS_IT_IS], [COARSE_ONLY, ...COARSE], ...PLANTS].map(([name = '', ...swaps]) => {
    let text = was;
    for (let i = 0; i < swaps.length; i += 2) {
      const from = swaps[i] ?? '',
        to = swaps[i + 1] ?? '',
        n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`cannot plant "${name}": its words are there ${String(n)} times`);
      text = text.replace(from, () => to);
    }
    return { name, text };
  });
  for (const { name, text } of texts.filter((_, i) => i % of === mine)) {
    writeFileSync(source, text);
    const b = spawnSync('cargo', ['build', '--release', '--locked', '--quiet'], { cwd: crate, encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`"${name}" does not build:\n${b.stderr}`);
    const failed = await cases(join(crate, 'target/release/lint-race'), saves, true),
      good = failed.length > 0 === (name !== FINE_AS_IT_IS && name !== COARSE_ONLY);
    if (!good) lived++;
    say(`${good ? 'ok   ' : 'LIVED'} ${name}: ${failed.length === 0 ? 'every case passes' : (failed[0] ?? '').slice(0, 200)}`);
  }
  return lived;
}

// ---------- random edits ----------

async function random(trees: readonly string[], seed: number, edits: number): Promise<number> {
  let state = seed >>> 0;
  const pick = (n: number): number => {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
  const l = live(grep, trees),
    want = await mapBounded(trees, 4, cold),
    first: Reply[] = [];
  let wrong = 0,
    cannot = 0,
    red = 0;
  for (const i of trees.keys()) {
    const r = await l.ask(i);
    first.push(r);
    if (!right(r, nth(want, i))) {
      wrong++;
      say(`WRONG at first, tree ${String(i)}: ${r.word} ${r.text.slice(0, 300)}; cold ${nth(want, i).join(' ').slice(0, 300)}`);
    }
  }
  const ms = (us: number): string => String(Math.round(us / 1000));
  const words = (r: Reply): string => `${ms(r.us)} ms, ${String(r.judged)} files judged, ${r.word} ${String(r.files.length)}`;
  say(`first answers: ${first.map(words).join(' | ')}`);
  const files = (root: string): string[] =>
    git(root, 'ls-files', '-z', '-co', '--exclude-standard')
      .split('\0')
      .filter(
        (f) =>
          CODE.test(f) &&
          ROOTS.split(',').some((r) => f.startsWith(`${r}/`)) &&
          existsSync(join(root, f)) &&
          !lstatSync(join(root, f)).isSymbolicLink(),
      );
  const us: number[] = [],
    none: number[] = [],
    judged: number[] = [];
  let last = '';
  const start = l.cpu();
  for (let n = 1; n <= edits; n++) {
    const t = pick(trees.length),
      root = nth(trees, t),
      all = files(root),
      f = n % 3 === 0 && last !== '' && existsSync(join(root, last)) ? last : nth(all, pick(all.length)),
      at = join(root, f),
      text = readFileSync(at, 'utf8');
    const kinds: Readonly<Record<string, () => void>> = {
      'a fault': () => {
        writeFileSync(at, `${text}\n${inside(f, BAD.replace('f()', `f${String(n)}()`))}`);
      },
      'a comment': () => {
        writeFileSync(at, `${text}\n// ${String(n)}\n`);
      },
      'as in the commit': () => {
        spawnSync('git', ['-C', root, 'checkout', '-q', 'HEAD', '--', f]);
      },
      'a new file': () => {
        const name = `new${String(n)}${['.ts', '.ts', '.test.ts', '.html'][pick(4)] ?? ''}`;
        writeFileSync(join(dirname(at), name), inside(name, pick(2) === 0 ? BAD : FINE));
      },
      gone: () => {
        unlinkSync(at);
      },
      'moved over it': () => {
        writeFileWhole(at, `${text}\nexport const v${String(n)} = JSON.parse('1') as number;\n`);
      },
      'another name': () => {
        renameSync(
          at,
          at.replace(CODE, (e) => `.moved${String(n)}${pick(2) === 0 ? '.test' : ''}${e}`),
        );
      },
      'its folder moved': () => {
        // An edit that the program has to notice, no second writer: nothing is written here.
        const dir = dirname(at);
        if (f.split('/').length > 3) renameSync(dir, `${dir}-${String(n)}`);
      },
      'the text of another tree': () => {
        const o = join(nth(trees, (t + 1) % trees.length), f);
        if (existsSync(o)) writeFileSync(at, readFileSync(o));
      },
      'a rule': () => {
        const d = join(root, 'packages/lint/ast-grep/rules'),
          names = readdirSync(d).filter((x) => x.endsWith('.yml')).toSorted(),
          y = join(d, nth(names, pick(names.length)));
        if (pick(2) === 0) unlinkSync(y);
        else writeFileSync(y, readFileSync(y, 'utf8').replace(/^ignores:.*(?:\n[ \t]+-.*)*\n/m, ''));
      },
      'another commit': () => {
        git(root, 'add', '-A');
        git(root, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'x');
        git(root, 'checkout', '-q', '--detach', `HEAD~${String(2 + pick(3))}`);
      },
    };
    const names = Object.keys(kinds),
      kind = n % 5 === 0 ? 'a rule' : n % 11 === 0 ? 'another commit' : nth(names, pick(names.length - 2));
    kinds[kind]?.();
    last = f;
    if (n % 2 === 0) l.tell('hear', t);
    const r = await l.ask(t);
    want[t] = await cold(root);
    const others = await mapBounded(
      [...trees.keys()].filter((i) => i !== t),
      4,
      async (i) => {
        const o = await l.ask(i);
        none.push(o.us);
        return right(o, nth(want, i));
      },
    );
    const ok = right(r, nth(want, t)) && others.every(Boolean);
    if (r.word === 'cannot') cannot++;
    if (r.word === 'found') red++;
    if (!ok) wrong++;
    if (!['a rule', 'another commit'].includes(kind)) {
      us.push(r.us);
      judged.push(r.judged);
    }
    const apart = ok ? '' : ` | ${r.text.slice(0, 200)}; cold ${nth(want, t).join(' ').slice(0, 200)}`;
    say(`${ok ? 'ok   ' : 'WRONG'} ${String(n)} tree ${String(t)} ${kind} ${f}: ${words(r)}${apart}`);
  }
  const mid = (a: readonly number[]): number => a.toSorted((x, y) => x - y)[a.length >> 1] ?? 0;
  const spent = l.cpu() - start;
  l.quit();
  // The old way on the same tree, and what one look costs with nothing to do.
  const t0 = performance.now(),
    old = spawnSync(
      'bash',
      ['-c', `TIMEFORMAT='%U %S'; time "${grep}" scan --config sgconfig.yml --globs '!**/fixtures/**' ${ROOTS.replaceAll(',', ' ')} >/dev/null 2>&1`],
      { cwd: trees[0], encoding: 'utf8' },
    ),
    wall = performance.now() - t0;
  const cpu = old.stderr
    .trim()
    .split(/\s+/)
    .slice(-2)
    .reduce((a, b) => a + Number(b), 0);
  say(`${String(edits)} edits, ${String(wrong)} different, ${String(red)} answers red, ${String(cannot)} times "cannot"`);
  say(`after an edit: ${ms(mid(us))} ms (middle), ${ms(Math.max(...us))} (worst), ${String(mid(judged))} files judged; else ${ms(mid(none))} ms`);
  say(`processor seconds a question, with the tools and the edits of rules and commits: ${(spent / (edits * trees.length)).toFixed(3)}`);
  say(`ast-grep cold over the folders: ${cpu.toFixed(2)} processor seconds, ${(wall / 1000).toFixed(2)} s`);
  return wrong;
}

if (verb === 'cases') {
  const f = await cases(program, Number(rest[0] ?? SAVES));
  say(`${String(Object.keys(CASES).length + 1)} cases, ${String(f.length)} wrong`);
  process.exitCode = f.length > 0 ? 1 : 0;
} else if (verb === 'random') process.exitCode = (await random((rest[0] ?? '').split(','), Number(rest[1] ?? 1), Number(rest[2] ?? 50))) > 0 ? 1 : 0;
else if (verb === 'door') process.exitCode = (await door()) > 0 ? 1 : 0;
else if (verb === 'plants') {
  const n = await plants(program, rest[0] ?? '0/1', Number(rest[1] ?? SAVES));
  say(`share ${rest[0] ?? 'all'} of ${String(PLANTS.length)} mistakes planted, ${String(n)} not caught`);
  process.exitCode = n > 0 ? 1 : 0;
} else {
  process.stderr.write('use: lint.ts cases|random|door|plants ...\n');
  process.exitCode = 64;
}
