#!/usr/bin/env node
// siso-vault: root shim; the CLI lives in packages/scar-promote/vault/bin/siso-vault.ts.
// `find` lives in packages/scar-promote/vault/find.ts.
import { findMain, vaultMain } from '../packages/scar-promote/vault/index.ts';
if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  process.exitCode = cmd === 'find' ? findMain(rest) : vaultMain(process.argv.slice(2));
}
