// siso-proved-skip <store> [--world=<second>-<seed> [--cage=<number>-<us>-<us>]] -- <command...>: runs the command, always, and says on stderr whether the
// proved skip would have skipped it. In a world the clock and random bytes are fixed (README.md).
// The proved Rattle program (core/) is the one that says skip. The exit code is the command's own; a wrong skip is a red command, so it is
// red here too, and is named. Where the proved program and its plain-code twin differ, a green command is red as well. Off unless you call it.
import { resolve } from 'node:path';
import { exitOf, few, recorderIn, shadow } from '../index.ts';

const [store, ...rest] = process.argv.slice(2), fixed = rest[0]?.match(/^--world=(\d{1,10}-.+)$/)?.[1];
const cage = fixed === undefined ? undefined : rest[1]?.match(/^--cage=(\d{3,6}-\d+-\d+)$/)?.[1]; // only inside cage/cage.sh
const [dash, ...command] = rest.slice(Number(fixed !== undefined) + Number(cage !== undefined));
if (store === undefined || dash !== '--' || command.length === 0) {
  console.error('siso-proved-skip <store> [--world=<second>-<seed>] -- <command...>');
  process.exit(2);
}
const dir = resolve(store), recorder = recorderIn(dir);
if (recorder === null) { console.error('siso-proved-skip: the recorder needs Linux and gcc'); process.exit(2); }
const said = shadow(dir, recorder, command, process.env, undefined, fixed, cage);
const would = said.would === 'skip' ? 'would skip' : `would run (${few(said.why)})`;
const kept = said.lost.length === 0 ? 'this pass is kept' : `not kept (${few(said.lost)})`;
console.error(`proved-skip: ${said.wrong ? 'WRONG SKIP: it would have skipped this red run' : would}; ${kept}`);
if (said.apart) console.error('proved-skip: THE PROVED PROGRAM AND THE PLAIN CODE DIFFER: one of the two is broken');
process.exitCode = exitOf(said);
