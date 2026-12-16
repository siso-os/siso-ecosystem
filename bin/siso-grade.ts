#!/usr/bin/env node
// siso-grade: the one canonical 100-signal, 7-layer zero-AI grader lives in packages/code-grader; this is its root shim.
import { main } from '../packages/code-grader/index.ts';
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
