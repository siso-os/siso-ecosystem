#!/usr/bin/env node
// siso-types: the type errors of a project, from a checker that stays in memory (packages/live-types/index.ts).
//   siso-types.ts [-p <tsconfig>] [--typeRoots <dir>]   the errors, as tsc --noEmit prints them. Exit 0 or 2, as tsc
//   siso-types.ts --proof [...]                          the same question to Microsoft's compiler, which has the last word
//   siso-types.ts status | stop                          the resident program: one for a machine and all its worktrees, gone after 20 idle minutes
//   siso-types.ts why                                    would it be used here, and if not, why not
//   siso-types.ts pin <release> <dir>                    write pin.json for the live-types-<machine> files in <dir>
//   siso-types.ts same <file> <machine>                  is <file> the pinned build? A pin whose source has moved on has nothing to compare
// When it cannot answer, one line says why and Microsoft's compiler runs instead.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { askLive, liveBinary, makePin, sameAsPinned } from '../packages/live-types/index.ts';

const root = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));

function microsoft(args: readonly string[]): number {
  const tsc = root('node_modules/@typescript/native/bin/tsc');
  const r = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false', ...args], { stdio: 'inherit' });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

export async function typesCli(args: readonly string[]): Promise<number> {
  const [verb, a, b] = args;
  if (verb === 'why') {
    const got = await liveBinary();
    process.stdout.write('bin' in got ? `used: ${got.bin}\n` : `not used: ${got.why}\n`);
    return 'bin' in got ? 0 : 1;
  }
  if (verb === 'pin' && a && b) {
    writeFileSync(root('packages/live-types/pin.json'), `${JSON.stringify(makePin(a, b), null, 2)}\n`);
    return 0;
  }
  if (verb === 'same' && a && b) {
    const { ok, line } = sameAsPinned(readFileSync(a), b);
    process.stdout.write(`${line}\n`);
    return ok ? 0 : 1;
  }
  if (verb === '--proof') return microsoft(args.slice(1));
  const said = await askLive(verb === 'status' || verb === 'stop' ? args : ['check', ...args], process.cwd());
  if ('status' in said) return said.status;
  process.stderr.write(`live-types is not used: ${said.why}\n`);
  return verb === 'status' || verb === 'stop' ? 1 : microsoft(args);
}

if (import.meta.main) process.exitCode = await typesCli(process.argv.slice(2));
