#!/usr/bin/env node
// CLI shim: all logic lives in ../index.ts (runCli) so it is unit-testable without spawning.
import { readFileSync } from 'node:fs';
import { runCli } from '../index.ts';

const result = runCli(process.argv.slice(2), {
  readStdin: () => readFileSync(0, 'utf8'),
  nowUtc: () => new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'),
});
if (result.stdout !== '') process.stdout.write(result.stdout);
if (result.stderr !== '') process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
process.exitCode = result.code;
