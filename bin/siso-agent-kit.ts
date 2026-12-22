#!/usr/bin/env node
// siso-agent-kit: birth agent homes (spawn), keep owner stores, check reasoning cards, pack and check releases of itself.
import { main } from '../packages/agent-kit/index.ts';

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
