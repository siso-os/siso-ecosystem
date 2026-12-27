// Shadow runs the command even on a hit. --apply may reuse a real-world pass for an exit-code-only check.
// Fixed worlds and certification always run. A disagreement between the two decisions makes a green command red.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { exitOf, few, recorderIn, shadow } from '../index.ts';

const [store, ...rest] = process.argv.slice(2), apply = rest[0] === '--apply';
const fixed = rest[0]?.match(/^--world=(\d{1,10}-.+)$/)?.[1];
const cage = fixed === undefined ? undefined : rest[1]?.match(/^--cage=(\d{3,6}-\d+-\d+)$/)?.[1]; // only inside cage/cage.sh
const [dash, ...command] = rest.slice(Number(apply || fixed !== undefined) + Number(cage !== undefined));
const [file, ...args] = command;
if (store === undefined || dash !== '--' || file === undefined) {
  console.error('siso-proved-skip <store> [--apply | --world=<second>-<seed>] -- <command...>');
  process.exit(2);
}
const dir = resolve(store), recorder = recorderIn(dir);
if (recorder === null) {
  if (!apply) { console.error('siso-proved-skip: the recorder needs Linux and gcc'); process.exit(2); }
  console.error('proved-skip: no recorder, running without a cache');
  process.exit(spawnSync(file, args, { stdio: ['ignore', 'inherit', 'inherit'] }).status ?? 1);
}
const said = shadow(dir, recorder, command, process.env, undefined, fixed, cage, apply ? 'apply' : 'shadow');
const would = said.would === 'skip' ? 'would skip' : `would run (${few(said.why)})`;
const kept = said.lost.length === 0 ? 'this pass is kept' : `not kept (${few(said.lost)})`;
if (said.skipped) console.error('proved-skip: skipped (verified pass)');
else console.error(`proved-skip: ${said.wrong ? 'WRONG SKIP: it would have skipped this red run' : would}; ${kept}`);
if (said.apart) console.error('proved-skip: THE PROVED PROGRAM AND THE PLAIN CODE DIFFER: one of the two is broken');
process.exitCode = exitOf(said);
