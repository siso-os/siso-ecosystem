// The type checkers being compared: the native programs themselves, without the Node launcher each package puts before its own.
import { spawn } from 'node:child_process';
import type { Said } from '../cases.core.ts';
import { programOf, type Checker } from '../fast-typecheck.ts';

async function program(name: string): Promise<string> {
  const found = await programOf(name, import.meta.url);
  if (found === null) throw new Error(`${name} has no program for this machine`);
  return found;
}

export const REFEREE = 'tsgo 7.1.2';
/** `bloody` is a downloaded bloody-tsc, which is on no registry. */
export async function checkers(bloody?: string): Promise<{ readonly referee: Checker; readonly others: readonly Checker[]; readonly next: Checker }> {
  const [tsgo, next, theo, oxc] = await Promise.all([program('@typescript/native'), program('@typescript/next'), program('tsc-rs'), program('tsrs')]);
  return {
    referee: { name: REFEREE, exe: tsgo, args: [] },
    others: [
      { name: 'tsc-rs 0.9.0', exe: theo, args: [] },
      { name: 'tsc-rs 0.9.0 --fast', exe: theo, args: ['--fast'] },
      { name: 'tsrs 7.1.0', exe: oxc, args: [] },
      { name: 'tsrs 7.1.0 --fast', exe: oxc, args: ['--fast'] },
      ...(bloody === undefined ? [] : [{ name: 'bloody-tsc 0.2.2', exe: bloody, args: [] }]),
    ],
    // tsc-rs is a port of a later TypeScript than the one we use, so where it differs it is asked whether that later one says the same.
    next: { name: 'tsgo 7.2.0-dev', exe: next, args: [] },
  };
}

const OWN_LIB = /(?:[^\s'"(]*node_modules\/@(?:typescript|tsc-rs|tsrs)\/[^\s'"(]*\/|bundled:\/\/\/libs\/)(lib\.[\w.]*d\.ts)/g;
export function ask(checker: Checker, args: readonly string[], cwd: string): Promise<Said> {
  return new Promise((done, fail) => {
    const out: Buffer[] = [];
    const child = spawn(checker.exe, [...args, ...checker.args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const late = setTimeout(() => { child.kill(); }, 120_000);
    child.stdout.on('data', (data: Buffer) => { out.push(data); });
    child.stderr.on('data', (data: Buffer) => { out.push(data); });
    child.on('error', (error) => { clearTimeout(late); fail(error); });
    child.on('close', (code) => {
      clearTimeout(late);
      // Each brings its own copy of lib.*.d.ts, in its package or inside the program, so the same error in one of them has another path in front.
      const text = Buffer.concat(out).toString().replace(OWN_LIB, '<lib>/$1');
      // Go ends a crash with the same code as a type error.
      done({ code: /^(?:panic|fatal error): /m.test(text) ? null : code, text });
    });
  });
}
