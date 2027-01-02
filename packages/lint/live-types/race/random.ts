// Random edits of a real tree, the live checker against Microsoft's compiler from zero after each: node random.ts <program> <tree> <seed> <edits>
// About two edits in three break something. A row for each edit goes to stdout; the exit is 1 when any answer differed.
// <tree> can be several, with commas: worktrees of one repo, all in one program. Then half of the edits go to the path that another tree just
// changed, a tree also changes branch or is forgotten and asked again, and after each edit every other tree must still say what it said.
// The rules are in edits.ts; here are the real programs.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomEdits } from './edits.ts';
import { compiler, errorsIn, live, needed, run } from './race.api.ts';

const [program = '', list = '', seed = '1', count = '20'] = process.argv.slice(2), MS = needed('MS'), trees = list.split(',');

const git = async (tree: string, ...args: string[]): Promise<string> => {
  const r = await run('git', ['-C', tree, ...args], tree);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.err}`);
  return r.out.trim();
};
const right = await randomEdits({
  ...live(program, trees[0]), git,
  truth: async (tree) => errorsIn((await compiler(MS, tree)).out),
  files: async (tree) => (await compiler(MS, tree, ['--listFilesOnly'])).out.split('\n'),
  read: (path) => readFileSync(path, 'utf8'), has: existsSync,
  write: (path, text) => { if (text === null) rmSync(path); else writeFileSync(path, text); },
  say: (text) => { process.stdout.write(text); },
}, trees, Number(seed), Number(count));
process.exitCode = right ? 0 : 1;
