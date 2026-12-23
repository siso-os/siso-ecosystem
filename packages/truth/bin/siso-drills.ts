#!/usr/bin/env node
// siso-drills: does this repo keep passwords or take payments? Then something has to try to get round them, on the running program.
//   node bin/siso.ts drills [folder]     (put it into your repo's own test: it needs no file, finds the pages by trying, and says how to mend what is wrong)
// Exit 0 = everything it tried is right, or this repo needs none; 1 = something is wrong; 2 = it could not run.
import { drills } from '../drills.ts';

try {
  process.exit(await drills(process.argv[2] ?? '.', (line) => { process.stdout.write(`${line}\n`); }));
} catch (e) {
  process.stderr.write(`siso drills: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
}
