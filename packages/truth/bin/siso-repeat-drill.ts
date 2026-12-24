#!/usr/bin/env node
// siso-repeat-drill: does this program keep one thing when it is asked twice, and never lose one that only looks like a repeat?
//   node bin/siso.ts repeat-drill <file>     (to write the file, copy packages/truth/fixtures/repeat-site/drill.mjs)
// Exit 0 = every case is right; 1 = something is wrong; 2 = it could not run.
import { DRILLS } from '../drills.ts';

process.exit(await DRILLS.repeat.run(process.argv.slice(2)));
