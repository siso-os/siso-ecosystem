#!/usr/bin/env node
// siso-warp-test: runs the test files that wait on a clock where waiting takes no time (../warpclock-runner.ts).
//   siso-warp-test.ts                     all that are named in ../warpclock-runner.json
//   siso-warp-test.ts FILE...             these of them
//   siso-warp-test.ts --require-warp ...  exit 2 where there is no such clock, instead of running in real time
//   siso-warp-test.ts --compare FILE...   both ways, declared or not: red when the two do not say the same
// or any test files, in real time, without a cold process each:
//   siso-warp-test.ts --batch FILE...     files proven pure together, every other alone (../pure-batch.ts)
//   siso-warp-test.ts --isolate FILE...   all in one process, each with its own modules (../module-isolator.ts)
//   siso-warp-test.ts --warm FILE...      each in a process that has already booted (../zygote-worker.ts)
//   siso-warp-test.ts --why FILE...       runs nothing: says which files are pure, and why the others are not
// Exit 0 green, 1 red, 2 usage or no clock.
import { parseArgs } from 'node:util';
import { makeGraph } from '../graph.ts';
import { runIsolated } from '../module-isolator.ts';
import { runPureBatch } from '../pure-batch.ts';
import { scanPurity } from '../pure-scan.ts';
import { warpTest } from '../warpclock-runner.ts';
import { warmPool } from '../zygote-worker.ts';
import type { FileResult } from '../exec.ts';

const say = (s: string): void => { process.stdout.write(`${s}\n`); };
const root = process.cwd();
const MODES = {
  batch: async (files: readonly string[]): Promise<readonly FileResult[]> => (await runPureBatch({ root, files })).results,
  isolate: (files: readonly string[]): Promise<readonly FileResult[]> => runIsolated({ root, files }),
  warm: async (files: readonly string[]): Promise<readonly FileResult[]> => {
    const pool = warmPool({ root, size: Math.min(files.length, 4) });
    try { return await pool.runAll(files); } finally { pool.close(); }
  },
};
function report(files: readonly string[], results: readonly FileResult[]): number {
  for (const r of results) say(r.ok ? `PASS ${r.file} (${r.counts.pass})` : `FAIL ${r.file}\n  ${r.errors.join('\n  ')}`);
  return results.length === files.length && results.every((r) => r.ok) ? 0 : 1;
}
async function main(): Promise<number> {
  const flag = { type: 'boolean', default: false } as const;
  const { values, positionals: files } = parseArgs({ allowPositionals: true,
    options: { compare: flag, 'require-warp': flag, batch: flag, isolate: flag, warm: flag, why: flag } });
  const modes = (['batch', 'isolate', 'warm', 'why'] as const).filter((m) => values[m]), [mode] = modes;
  if (mode === undefined) return warpTest(root, files, { compare: values.compare, requireWarp: values['require-warp'], say });
  if (modes.length > 1 || files.length === 0 || values.compare || values['require-warp']) throw new Error(`--${mode} takes test files and no other mode`);
  if (mode !== 'why') return report(files, await MODES[mode](files));
  for (const p of scanPurity(makeGraph(root), files)) say(p.pure ? `pure   ${p.file}` : `alone  ${p.file}\n  ${p.reasons.join('\n  ')}`);
  return 0;
}
try { process.exitCode = await main(); } catch (e) {
  say(`siso-warp-test: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 2;
}
