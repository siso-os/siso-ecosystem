#!/usr/bin/env node
// `ast-grep scan` with the same arguments, findings and exit code, over only the files in which the engine saw something for it to say.
//   node <kit>/packages/gates/bin/siso-ast-grep.ts scan --config <sgconfig.yml> [--globs '!**/fixtures/**'] [file or folder]...
// Whatever the engine does not know (an argument, a word in a rule), and a machine without it: ast-grep reads everything, and a line says so.
import { spawnSync } from 'node:child_process';
import { resolveBin } from '../v2/lint-owners.ts';
import { toRead } from '../v2/sg-door.ts';

const ROOM = 200 * 1024;
export async function main(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  const [word, ...args] = argv, say = (line: string): void => { process.stderr.write(`siso-ast-grep: ${line}\n`); };
  let now = argv;
  const left = word === 'scan' ? await toRead(cwd, args) : { why: `${word ?? 'no word'} is not scan` };
  if ('why' in left) say(`ast-grep reads everything: ${left.why}`);
  else {
    say(`${left.files.length} of ${left.of} file(s) for ast-grep to read`);
    if (left.files.length === 0) return 0;
    if (Buffer.byteLength(left.files.join(' ')) < ROOM) now = ['scan', ...left.words, ...left.files];
  }
  const r = spawnSync(resolveBin(cwd, 'ast-grep'), [...now], { cwd, stdio: 'inherit' });
  return r.status ?? 3; // killed, or never started
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
