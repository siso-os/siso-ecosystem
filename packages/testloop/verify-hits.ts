// Spot-audit the cache: after a green run, re-run a few of the files it served from cache, cold. A cached pass that now fails
// means an entry was poisoned or a test reads an input the cache key never saw, and the run is red.
// Adapted from pingdotgg/t3code scripts/test-cached.ts @ 2df0ccd6 (MIT, (c) 2026 T3 Tools Inc.; THIRD_PARTY_NOTICES.md):
// the pick is ranked by sha256(run:attempt:file), so one CI run always audits the same files and the next run audits others.
import { createHash } from 'node:crypto';
import type { FileReport, SuiteOptions, SuiteResult } from './suite.ts';

export interface HitAudit { readonly hits: number; readonly picked: readonly string[]; readonly failed: readonly string[]; readonly ms: number }

/** The run's seed: the CI run and attempt, or `local:1`. */
export const auditSeed = (env: NodeJS.ProcessEnv): string => `${env['GITHUB_RUN_ID'] || 'local'}:${env['GITHUB_RUN_ATTEMPT'] || '1'}`;

/** The first `n` of `files` by sha256(seed:file). Pure. */
export function pickHits(files: readonly string[], n: number, seed: string): string[] {
  const rank = (f: string): string => createHash('sha256').update(`${seed}:${f}`).digest('hex');
  return files.map((f) => ({ f, r: rank(f) })).toSorted((a, b) => a.r.localeCompare(b.r)).slice(0, n).map((x) => x.f);
}

/** Re-run `n` cache hits of a green run cold through `rerun` (runSuite), and name every one that now fails. */
export async function auditHits(o: SuiteOptions, r: SuiteResult, n: number, seed: string,
  rerun: (o: SuiteOptions) => Promise<SuiteResult>): Promise<HitAudit> {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`--verify-hits must be a positive whole number, got ${String(n)}: nothing would be checked, and a vacuous green is red`);
  }
  const hits = r.files.filter((f) => f.status === 'cached').map((f) => f.file);
  const picked = pickHits(hits, n, seed);
  if (picked.length === 0) return { hits: 0, picked, failed: [], ms: 0 };
  const cold = await rerun({ ...o, mode: 'cold', changed: false, files: picked });
  // A re-run counts only if it ran and passed at least one test and skipped none: a skipped, todo or empty file proves nothing.
  const proved = (f: FileReport): boolean => f.status === 'pass' && f.counts !== null && f.counts.pass > 0 && f.counts.skip + f.counts.todo === 0;
  const passed = new Set(cold.files.filter(proved).map((f) => f.file));
  return { hits: hits.length, picked, failed: picked.filter((f) => !passed.has(f)), ms: cold.wallMs };
}

export function formatAudit(a: HitAudit): string {
  // No hit means this run trusted no cached verdict: every file ran fresh, so there is nothing a cache could have hidden.
  if (a.picked.length === 0) return 'verify-hits: no cache hits in this run; every file ran fresh, so no cached verdict was trusted\n';
  const head = `verify-hits: re-ran ${String(a.picked.length)} of ${String(a.hits)} cache hit(s) cold in ${String(a.ms)} ms`;
  if (a.failed.length === 0) return `${head}: all still pass\n`;
  const list = a.failed.map((f) => `  ${f}\n`).join('');
  return `${head}: ${String(a.failed.length)} cached pass(es) now fail, skip or run no test; the cache served a stale green:\n${list}`;
}
