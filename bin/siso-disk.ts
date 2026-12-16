#!/usr/bin/env node
// siso-bedrock-disk: root shim; the CLI lives in packages/host/bin/siso-disk.ts.
import { diskMain } from '../packages/host/index.ts';
if (import.meta.main) process.exitCode = diskMain(process.argv.slice(2));
