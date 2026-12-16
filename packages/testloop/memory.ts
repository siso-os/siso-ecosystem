// What the runner learns across runs, kept apart from verdicts: each file's last wall time (the LPT schedule) and the
// files that cannot run under ftrace. Losing it costs speed, never correctness: no verdict is ever read from it.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MEMORY_SCHEMA, parseMemory, readJson } from './parse.ts';
import type { Memory } from './parse.ts';

const memoryFile = (cacheDir: string): string => join(cacheDir, 'memory.json');
const sorted = <T>(m: ReadonlyMap<string, T>): Record<string, T> => Object.fromEntries([...m].toSorted(([a], [b]) => (a < b ? -1 : 1)));

export const loadMemory = (cacheDir: string): Memory => parseMemory(readJson(memoryFile(cacheDir)));

export function saveMemory(cacheDir: string, m: Memory): void {
  mkdirSync(cacheDir, { recursive: true });
  const file = memoryFile(cacheDir);
  writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify({ schema: MEMORY_SCHEMA, timings: sorted(m.timings), untraced: sorted(m.untraced) }, null, 1)}\n`);
  renameSync(`${file}.${process.pid}.tmp`, file);
}
