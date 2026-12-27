#!/usr/bin/env node
// siso-connected-check: verify declared parts are reachable from real starting points.
import { runConnectedCheckCli } from '../packages/code-grader/index.ts';
if (import.meta.main) process.exitCode = runConnectedCheckCli(process.argv.slice(2));
