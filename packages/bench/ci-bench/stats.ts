// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { percentile } from '../runner.ts';

export function git(repo: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10000, maxBuffer: 16777216 });
  return result.status === 0 ? result.stdout : '';
}
export const pct = (n: number, total: number) => (total ? Math.round((10000 * n) / total) / 100 : 0);
export const quantile = (values: number[], p = 0.5) =>
  values.length
    ? percentile(
        values.toSorted((a, b) => a - b),
        p,
      )
    : null;
