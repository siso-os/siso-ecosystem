#!/usr/bin/env node
// siso-bench: root shim; the CLI lives in packages/bench/bin/siso-bench.ts.
import { benchMain } from '../packages/bench/index.ts';
if (import.meta.main) process.exitCode = benchMain(process.argv.slice(2));
