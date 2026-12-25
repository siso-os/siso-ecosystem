// The type checkers being compared: the native programs themselves, without the Node launcher each package puts before its own.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as module from 'node:module';
import * as path from 'node:path';
import * as url from 'node:url';
import type { Said } from '../cases.core.ts';

const need = module.createRequire(import.meta.url);

async function program(name: string): Promise<string> {
  const lib = path.join(path.dirname(need.resolve(`${name}/package.json`)), 'lib/getExePath.js');
  const loaded: unknown = await import(url.pathToFileURL(lib).href);
  const find: unknown = typeof loaded === 'object' && loaded !== null && 'default' in loaded ? loaded.default : null;
  const found: unknown = typeof find === 'function' ? find({ fs, module, path, url }) : null;
  if (typeof found !== 'string') throw new Error(`${name} has no program for this machine`);
  return found;
}

export interface Checker { readonly name: string; readonly exe: string; readonly args: readonly string[] }

export const REFEREE = 'tsgo 7.1.2';
export async function checkers(): Promise<{ readonly referee: Checker; readonly others: readonly Checker[]; readonly next: Checker }> {
  const [tsgo, next, theo, oxc] = await Promise.all([program('@typescript/native'), program('@typescript/next'), program('tsc-rs'), program('tsrs')]);
  return {
    referee: { name: REFEREE, exe: tsgo, args: [] },
    others: [
      { name: 'tsc-rs 0.9.0', exe: theo, args: [] },
      { name: 'tsc-rs 0.9.0 --fast', exe: theo, args: ['--fast'] },
      { name: 'tsrs 7.1.0', exe: oxc, args: [] },
      { name: 'tsrs 7.1.0 --fast', exe: oxc, args: ['--fast'] },
    ],
    // tsc-rs is a port of a later TypeScript than the one we use, so where it differs it is asked whether that later one says the same.
    next: { name: 'tsgo 7.2.0-dev', exe: next, args: [] },
  };
}

export function ask(checker: Checker, args: readonly string[], cwd: string): Promise<Said> {
  return new Promise((done, fail) => {
    const out: Buffer[] = [];
    const child = spawn(checker.exe, [...args, ...checker.args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    child.stdout.on('data', (data: Buffer) => { out.push(data); });
    child.stderr.on('data', (data: Buffer) => { out.push(data); });
    child.on('error', fail);
    child.on('close', (code) => {
      const text = Buffer.concat(out).toString();
      // Go ends a crash with the same code as a type error.
      done({ code: /^(?:panic|fatal error): /m.test(text) ? null : code, text });
    });
  });
}
