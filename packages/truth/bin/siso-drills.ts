#!/usr/bin/env node
// siso-drills: does this repo keep passwords or take payments? Then something has to try to get round them, on the running program.
//   node bin/siso.ts drills [folder]     (put it into your repo's own test: it needs no file, finds the pages by trying, and says how to mend what is wrong)
//   node bin/siso.ts drills . --since <commit>   (what the shared check of a pull request runs: only when the change touches a sign-in)
// Exit 0 = everything it tried is right, or this repo needs none; 1 = something is wrong; 2 = it could not run.
import { drillsCli } from '../drills.ts';

process.exit(await drillsCli(process.argv.slice(2), (line) => { process.stdout.write(`${line}\n`); }, (line) => { process.stderr.write(`${line}\n`); }));
