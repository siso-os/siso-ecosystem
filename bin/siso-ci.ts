#!/usr/bin/env node
// siso-ci: unified SISO CI entrypoint composing Bedrock's proof-store, physics gate, supply gate, speed-audit, and merge train.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ciMain } from '../packages/ci/index.ts';

export { ciMain };

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await ciMain(process.argv.slice(2));
}
