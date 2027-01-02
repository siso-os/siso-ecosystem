// Audit changed-mode decisions with fresh executions. A failed sample is a failed suite.
import { join } from 'node:path';
import { writeFileWhole } from '../contract/contract.api.ts';
import { readJson } from './parse.ts';
import { sha256 } from './state.ts';
import { readSymbolMap, type SymbolMap } from './symbol-select.ts';

export function auditTurn(dir: string, readOnly: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const run = Number(env['GITHUB_RUN_NUMBER']);
  if (join(dir, '../..') === env['GITHUB_WORKSPACE'] && Number.isSafeInteger(run) && run > 0) return run;
  const path = join(dir, 'selection-turn.json');
  const old = readJson(path);
  const turn = typeof old === 'number' && Number.isSafeInteger(old) && old >= 0 ? old + 1 : 1;
  if (!readOnly) writeFileWhole(path, String(turn));
  return turn;
}

export function symbolRecording(root: string, warn: (line: string) => void = line => { process.stderr.write(line); }): SymbolMap | null {
  try {
    const map = readSymbolMap(join(root, '.out', 'symbol-select', 'symbol-map.json'));
    if (map?.node === process.version && Object.values(map.cover).every(group =>
      Object.values(group).every(e => e.r.length && e.r.every(([lo, hi]) => lo > 0 && lo <= hi)))) return map;
  } catch { warn('siso-test: unreadable symbol map, using graph selection\n'); return null; }
  warn('siso-test: missing, invalid or incompatible symbol map, using graph selection\n');
  return null;
}

export function shadow(file: string, turn: number): boolean {
  return Number.parseInt(sha256(`${turn}\0${file}`).slice(0, 8), 16) % 20 === 0;
}

// Commit-seeded shadow audit. A selector that skips tests is trusted only while a sample of what it skipped keeps passing.
// The sample is seeded by the head commit, so a rerun of one head audits the same files and every new head audits others.
// A slice of the sample, the canary, runs with the cache off: a cached pass whose fresh run fails is an input the
// observer missed, a failure anywhere else is an edge the selector missed. Either one fails the run.

/** 500 basis points: 5% of the skipped tests run as the shadow audit. */
export const DEFAULT_SHADOW_BPS = 500;
/** One in this many shadow files (at least one when the sample is non-empty) is the uncached canary. */
export const SHADOW_CANARY_DIVISOR = 8;

/** The skipped tests to audit: the same seed and list always pick the same files; `bps` of 10000 picks all. Input order kept. */
export function shadowSample(skipped: readonly string[], seed: string, bps: number = DEFAULT_SHADOW_BPS): string[] {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError(`shadowBps must be an integer 0..10000, got ${String(bps)}`);
  if (seed === '') throw new RangeError('shadow seed must be non-empty (use the head commit sha)');
  return skipped.filter((t) => Number.parseInt(sha256(`${seed}\0${t}`).slice(0, 8), 16) % 10_000 < bps);
}

export interface ShadowSplit {
  /** Runs fresh, with every cache off. */
  readonly canary: readonly string[];
  /** May be served by a verified cache receipt. */
  readonly cached: readonly string[];
}

/** Splits a sample into ceil(n / 8) canary files, ranked by sha256 over the whole sample and the file, and the rest. The canary
 *  rotates with every sample and stays the same on every rerun of one. Input order kept. */
export function shadowCanary(sample: readonly string[]): ShadowSplit {
  if (sample.length === 0) return { canary: [], cached: [] };
  const salt = sample.join('\n');
  const ranked = sample.map((f) => ({ f, r: sha256(`${salt}\0${f}`) })).toSorted((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0));
  const picked = new Set(ranked.slice(0, Math.ceil(sample.length / SHADOW_CANARY_DIVISOR)).map((x) => x.f));
  return { canary: sample.filter((f) => picked.has(f)), cached: sample.filter((f) => !picked.has(f)) };
}

export interface ShadowRun {
  readonly file: string;
  readonly ok: boolean;
  /** Served from a cache receipt, not executed. */
  readonly fromCache: boolean;
  /** A receipt that verified for this file existed when it ran (what the cache would have served). */
  readonly hadReceipt: boolean;
}

export interface ShadowVerdict {
  readonly ok: boolean;
  /** Skipped by the selector, red when run: an edge the selector does not know. */
  readonly falseSkips: readonly string[];
  /** Canary files red on a fresh run though a receipt verified: an input the observer never recorded. */
  readonly cacheGaps: readonly string[];
  /** Planned shadow files with no run, and canary files the cache served: an audit that did not happen. */
  readonly unaudited: readonly string[];
  readonly lines: readonly string[];
}

/** Judges the shadow runs against their plan. Fails closed: a sampled file with no fresh verdict is as red as a false skip. */
export function judgeShadow(plan: ShadowSplit, runs: readonly ShadowRun[]): ShadowVerdict {
  const byFile = new Map(runs.map((r) => [r.file, r]));
  const canary = new Set(plan.canary);
  const falseSkips: string[] = [], cacheGaps: string[] = [], unaudited: string[] = [];
  for (const file of [...plan.canary, ...plan.cached]) {
    const run = byFile.get(file);
    if (run === undefined || (canary.has(file) && run.fromCache)) { unaudited.push(file); continue; }
    if (run.ok) continue;
    falseSkips.push(file);
    if (canary.has(file) && run.hadReceipt) cacheGaps.push(file);
  }
  const lines = [
    ...falseSkips.map((f) => `shadow: ${f} was skipped but fails: add the missing edge to the selector`),
    ...cacheGaps.map((f) => `shadow-canary: ${f} holds a verified receipt but fails fresh: the observer missed one of its inputs`),
    ...unaudited.map((f) => `shadow: ${f} was sampled but never ran fresh: the audit did not happen`),
  ];
  return { ok: lines.length === 0, falseSkips, cacheGaps, unaudited, lines };
}
