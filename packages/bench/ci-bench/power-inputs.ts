// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCoverage, parseMutationSummary } from './power-score.ts';

export interface PowerFiles {
  coverageFile?: string;
  mutationSummary?: string;
}

function named(path: string, parse: (text: string) => number | null, what: string): number {
  const value = parse(readFileSync(path, 'utf8'));
  if (value === null) throw new Error(`no ${what} in ${path}`);
  return value;
}

/** A file the caller names must hold a number. One that only happens to lie there may be broken, and then nothing was measured. */
export function powerInputs(repo: string, files: PowerFiles) {
  const lying = (file: string): number | null => {
    try {
      return parseCoverage(readFileSync(join(repo, 'coverage', file), 'utf8'));
    } catch {
      return null;
    }
  };
  return {
    coveragePct: files.coverageFile ? named(files.coverageFile, parseCoverage, 'line coverage') : lying('coverage-summary.json') ?? lying('lcov.info'),
    mutationKillRate: files.mutationSummary ? named(files.mutationSummary, parseMutationSummary, 'mutation result') : null,
  };
}
