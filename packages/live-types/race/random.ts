// Random edits of a real tree, the live checker against Microsoft's compiler from zero after each: node random.ts <program> <tree> <seed> <edits>
// About two edits in three break something. A row for each edit goes to stdout; the exit is 1 when any answer differed.
// <tree> can be several, with commas: worktrees of one repo, all in one program. Then half of the edits go to the path that another tree just
// changed, a tree also changes branch or is forgotten and asked again, and after each edit every other tree must still say what it said.
// The rules are in edits.ts; here are the real programs.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomEdits } from './edits.ts';
import { compiler, CONFIG, errorsIn, needed, run, TYPES } from './race.api.ts';

const [program = '', list = '', seed = '1', count = '20'] = process.argv.slice(2), MS = needed('MS'), trees = list.split(',');

/** The program over stdin: `edit <file>...` and `errors`. */
function live(): { line: () => Promise<string>; ask: (question: string) => Promise<string>; errors: () => Promise<string[]>; quit: () => void } {
  const p = spawn(program, ['stdio', CONFIG, ...(TYPES ? [TYPES] : [])], { cwd: trees[0], stdio: ['pipe', 'pipe', 'inherit'] });
  let have = Buffer.alloc(0), dead = false, wake = (): void => { /* nobody waits */ };
  p.stdout.on('data', (d: Buffer) => { have = Buffer.concat([have, d]); wake(); });
  p.on('exit', () => { dead = true; wake(); });
  const take = async (size: () => number): Promise<string> => {
    while (size() < 0 || have.length < size()) {
      if (dead) throw new Error('the live checker ended');
      await new Promise<void>((ok) => { wake = ok; });
    }
    const n = size(), text = have.subarray(0, n).toString();
    have = have.subarray(n);
    return text;
  };
  const line = (): Promise<string> => take(() => have.indexOf(10) + 1 || -1);
  const ask = (question: string): Promise<string> => { p.stdin.write(`${question}\n`); return line(); };
  const errors = async (): Promise<string[]> => { const n = Number((await ask('errors')).split(' ')[1]); return errorsIn(await take(() => n)); };
  return { line, ask, errors, quit: () => { p.stdin.write('quit\n'); } };
}

const git = async (tree: string, ...args: string[]): Promise<string> => {
  const r = await run('git', ['-C', tree, ...args], tree);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.err}`);
  return r.out.trim();
};
const right = await randomEdits({
  ...live(), git,
  truth: async (tree) => errorsIn((await compiler(MS, tree)).out),
  files: async (tree) => (await compiler(MS, tree, ['--listFilesOnly'])).out.split('\n'),
  read: (path) => readFileSync(path, 'utf8'), has: existsSync,
  write: (path, text) => { if (text === null) rmSync(path); else writeFileSync(path, text); },
  say: (text) => { process.stdout.write(text); },
}, trees, Number(seed), Number(count));
process.exitCode = right ? 0 : 1;
