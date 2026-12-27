#!/usr/bin/env node
// siso-connected-check: verify declared parts are reachable from real starting points (uses code-grader's module graph).
import { runConnectedCheckCli } from '../packages/code-grader/index.ts';
if (import.meta.main) process.exitCode = runConnectedCheckCli(process.argv.slice(2));
