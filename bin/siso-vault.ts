#!/usr/bin/env node
// siso-vault: root shim; the CLI lives in packages/vault/bin/siso-vault.ts.
import { vaultMain } from '../packages/vault/index.ts';
if (import.meta.main) process.exitCode = vaultMain(process.argv.slice(2));
