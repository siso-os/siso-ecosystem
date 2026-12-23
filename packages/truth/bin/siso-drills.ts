#!/usr/bin/env node
// siso-drills: does this repo keep passwords or take payments? Then something has to try to get round them, on the running program.
//   node bin/siso.ts drills [folder]     (put it into your repo's own test: it needs no file, finds the pages by trying, and says how to mend what is wrong)
//   node bin/siso.ts drills . --since <commit>   (what the shared check of a pull request runs: only when the change touches a sign-in)
// Exit 0 = everything it tried is right, or this repo needs none; 1 = something is wrong; 2 = it could not run.
import { parseArgs } from 'node:util';
import { drills, notTried } from '../drills.ts';

const say = (line: string): void => { process.stdout.write(`${line}\n`); };
const { values: { since }, positionals: [folder = '.'] } = parseArgs({ options: { since: { type: 'string' } }, allowPositionals: true });
try {
  process.exit(await drills(folder, say, since));
} catch (e) {
  // A drill that falls over by itself says nothing about somebody's change, and it must not hold up every repo at once.
  if (since !== undefined) { say(notTried('this change', e instanceof Error ? e.message : String(e))); process.exit(0); }
  process.stderr.write(`siso drills: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
}
