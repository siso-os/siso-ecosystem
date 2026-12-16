#!/usr/bin/env node
// Entry point; usage, options and exit codes are in src/ablate-runner.ts.
import { mainAblateRun } from '../src/ablate-runner.ts';

process.exitCode = await mainAblateRun(process.argv.slice(2));
