// What the two races share: the project and Microsoft's compiler, the referee. The tree is a throwaway copy: both races write in it.
//   MS      Microsoft's compiler, the native program
//   CONFIG  the tsconfig, from the tree's root (tsconfig.json)
//   TYPES   the type roots, when the project needs them named
import { spawn } from 'node:child_process';

export const CONFIG = process.env['CONFIG'] ?? 'tsconfig.json';
export const TYPES = process.env['TYPES'] ?? '';
const FLAGS = ['--noEmit', '--pretty', 'false', '-p', CONFIG, ...(TYPES ? ['--typeRoots', TYPES] : [])];

export interface Run { readonly code: number | null; readonly out: string; readonly err: string; readonly ms: number }
export function run(cmd: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<Run> {
  const start = performance.now();
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { cwd, env: { PATH: process.env['PATH'], HOME: process.env['HOME'], ...env } }), out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => { out.push(d); });
    p.stderr.on('data', (d: Buffer) => { err.push(d); });
    p.on('error', fail);
    p.on('close', (code) => { done({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString().trim(), ms: performance.now() - start }); });
  });
}

/** The compiler from zero, with the project's flags. */
export function compiler(cmd: string, tree: string, more: readonly string[] = []): Promise<Run> {
  return run(cmd, [...FLAGS, ...more], tree);
}

/** The errors, sorted. An error with its indented lines is one. */
export function errorsIn(text: string): string[] {
  const all: string[] = [];
  for (const line of text.split('\n')) {
    if (/error TS\d+/.test(line) && !line.startsWith(' ')) all.push(line);
    else if (line.startsWith(' ') && all.length > 0) all.push(`${all.pop() ?? ''}\n${line}`);
  }
  return all.toSorted();
}

/** The program over stdin: `edit <file>...` and `errors`. */
export interface Live {
  readonly line: () => Promise<string>;
  readonly ask: (question: string) => Promise<string>;
  readonly errors: () => Promise<string[]>;
  readonly quit: () => void;
}
export function live(program: string, cwd: string | undefined): Live {
  const p = spawn(program, ['stdio', CONFIG, ...(TYPES ? [TYPES] : [])], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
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

export function needed(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`set ${name}`);
  return v;
}
