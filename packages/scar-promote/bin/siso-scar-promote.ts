#!/usr/bin/env node
// siso-scar-promote: see ../cli.ts.
import { runScarPromote } from '../index.ts';

process.exitCode = runScarPromote(process.argv.slice(2), { out: (l) => { console.log(l); }, err: (l) => { console.error(l); }, env: process.env });
