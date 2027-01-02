#!/usr/bin/env node
// siso-evolve: Impossible-Goal ratchet CLI shim. Lives at bin/siso-evolve.ts; the logic is packages/radar/evolve/cli.ts.
import { main } from '../packages/radar/evolve/index.ts';

process.exitCode = main(process.argv.slice(2));
