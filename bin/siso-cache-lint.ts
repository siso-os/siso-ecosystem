#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cacheLintCli, runCacheLint } from '../packages/bench/cachelint/index.ts';

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = cacheLintCli(runCacheLint);
}
