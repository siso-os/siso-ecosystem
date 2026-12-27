#!/usr/bin/env node
// siso-door-tester: loopback-only security probe runner built on dev-fuzz-guard and openapi-export.
import { runDoorTesterCli } from '../packages/ui-verify/index.ts';
if (import.meta.main) process.exitCode = await runDoorTesterCli(process.argv.slice(2));
