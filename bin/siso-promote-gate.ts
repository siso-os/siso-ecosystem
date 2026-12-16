#!/usr/bin/env node
// siso-promote-gate: root shim; the CLI lives in packages/vault/bin/siso-promote-gate.ts.
import { promoteGateMain } from '../packages/vault/index.ts';
if (import.meta.main) process.exitCode = promoteGateMain(process.argv.slice(2));
