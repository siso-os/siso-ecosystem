#!/usr/bin/env node
// siso-agent-kit: install, update, roll back and check the 3-tier (global -> client -> slice) agent kit, gate what flows upstream, gate
// reasoning cards, log kit edits (evolve), keep owner stores, birth agent homes (spawn). Built to be improved by the agents that use it.
import { main } from '../packages/agent-kit/index.ts';

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
