#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// bedrock-bench: ONE unified 7-dimension benchmark & scorecard CLI for any repository.
// Exit: 0 pass, 1 score below --min-score, 2 bad usage or unreadable target.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unifiedBenchMain } from '../packages/bench/index.ts';

export function main(argv: readonly string[]): number {
  return unifiedBenchMain(argv);
}

if (
  process.argv[1] !== undefined
  && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = unifiedBenchMain(process.argv.slice(2));
}
