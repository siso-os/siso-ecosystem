#!/usr/bin/env node
// siso-promote-gate: root shim; the CLI lives in packages/scar-promote/vault/bin/siso-promote-gate.ts.
import { promoteGateMain } from '../packages/scar-promote/vault/index.ts';
if (import.meta.main) process.exitCode = promoteGateMain(process.argv.slice(2));
