// siso-trace-lock: 0-LLM-token sealed spells over packages/trace-compile (siso.trace-lock/1).
import { traceLockMain } from '../packages/trace-compile/index.ts';

if (import.meta.main) process.exitCode = await traceLockMain(process.argv.slice(2));
