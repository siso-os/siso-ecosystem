// What the runner learns across runs, kept apart from verdicts: each file's last wall time (the LPT schedule) and the
// files that cannot run under ftrace. Losing it costs speed, never correctness: no verdict is ever read from it.
import { join } from 'node:path';
import { writeFileWhole } from '../contract/contract.api.ts';
import { MEMORY_SCHEMA, parseMemory, readJson } from './parse.ts';
import type { Memory } from './parse.ts';

const memoryFile = (cacheDir: string): string => join(cacheDir, 'memory.json');
const sorted = <T>(m: ReadonlyMap<string, T>): Record<string, T> => Object.fromEntries([...m].toSorted(([a], [b]) => (a < b ? -1 : 1)));

export const loadMemory = (cacheDir: string): Memory => parseMemory(readJson(memoryFile(cacheDir)));

export function saveMemory(cacheDir: string, m: Memory): void {
  const body = { schema: MEMORY_SCHEMA, timings: sorted(m.timings), untraced: sorted(m.untraced) };
  // Keep a portable flat table for the next checkout. Never change a live shard split using local timings.
  writeFileWhole(join(cacheDir, 'test-costs.json'), `${JSON.stringify(body.timings, null, 1)}\n`);
  writeFileWhole(memoryFile(cacheDir), `${JSON.stringify(body, null, 1)}\n`);
}
