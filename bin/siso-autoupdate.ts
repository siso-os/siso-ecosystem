#!/usr/bin/env node
// siso-autoupdate: root shim; the CLI lives in packages/kit/bin/siso-autoupdate.ts.
import { autoupdateMain } from '../packages/kit/index.ts';
if (import.meta.main) process.exitCode = autoupdateMain(process.argv.slice(2));
