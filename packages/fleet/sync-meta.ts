// sync-meta: regenerates the three files an external auditor reads first, so none of them drifts from the tree.
//   BEDROCK-STATUS.json        <= 400 bytes: version, grade100, benchP50Ms, lintBudget, skillsCount, howToUpdate
//   corpus/corpus-index.json   bytes + sha256 of every indexed corpus file, and the totals
//   REPO-MAP.md                packages/fleet/map-gen.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadBudgets, runBenchmarks } from '../bench/index.ts';
import type { BenchResult, Budget, RunOptions } from '../bench/index.ts';
import { gradeRepo } from '../code-grader/index.ts';
import { isRecord, parseJson, readJsonFile, sha256 } from '../contract/contract.api.ts';
import { checkOrWriteRepoMap } from './map-gen.ts';

export const STATUS_FILE = 'BEDROCK-STATUS.json';
export const STATUS_MAX_BYTES = 400;
export const HOW_TO_UPDATE_CMD = 'node bin/siso.ts route <task>';
const INDEX_FILE = 'corpus/corpus-index.json';
const INNER_BENCH = ['ast-grep-1f', 'oxlint-1f', 'tsgo-warm', 'unit-test-1f'] as const;
const STATUS_KEYS = ['benchP50Ms', 'grade100', 'howToUpdate', 'lintBudget', 'skillsCount', 'version'] as const;
const num = (r: unknown, k: string): number => (isRecord(r) && typeof r[k] === 'number' ? r[k] : 0);

export type BenchRunner = (budgets: readonly Budget[], options: RunOptions) => BenchResult[];

export interface SyncMetaDeps {
  readonly runBench?: BenchRunner;
  readonly checkRuns?: number;
  readonly maxDriftRatio?: number;
}

export interface StatusFreshnessResult {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

function innerBudgets(repo: string): Budget[] {
  const budgets = loadBudgets(join(repo, 'packages/bench/budgets.json')).filter((b) =>
    INNER_BENCH.some((id) => id === b.id),
  );
  if (budgets.length !== INNER_BENCH.length) {
    throw new Error(`sync-meta: missing inner benchmark budget(s); expected ${INNER_BENCH.join(', ')}`);
  }
  return budgets.toSorted((a, b) => a.id.localeCompare(b.id));
}

function measureInnerBench(repo: string, runs: number, runBench: BenchRunner): Record<string, number> {
  const budgets = innerBudgets(repo);
  const results = runBench(budgets, { root: repo, runs });
  const failed = results.filter((r) => r.exitCode !== 0);
  if (failed.length > 0) {
    const detail = failed.map((r) => `${r.id} (exit ${r.exitCode})`).join(', ');
    throw new Error(`sync-meta: refusing to publish p50 timings for failed benchmark(s): ${detail}`);
  }
  return Object.fromEntries(
    results.toSorted((a, b) => a.id.localeCompare(b.id)).map((r) => [r.id, Math.round(r.p50Ms * 10) / 10]),
  );
}

/** The status document; `bench` measures inner-loop p50s and refuses to publish any non-zero benchmark exit. */
export function statusOf(repo: string, bench: boolean, runBench: BenchRunner = runBenchmarks): Record<string, unknown> {
  const pkg = readJsonFile(join(repo, 'package.json'));
  const shape = readJsonFile(join(repo, 'shape-budget.json'));
  const skills = readdirSync(join(repo, 'skills')).filter((d) => existsSync(join(repo, 'skills', d, 'SKILL.md')));
  const benchP50Ms = bench ? measureInnerBench(repo, 3, runBench) : {};
  return {
    version: isRecord(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : '0.0.0',
    grade100: Math.round(gradeRepo(repo).overall * 100) / 100,
    benchP50Ms,
    lintBudget: { sourceLines: num(shape, 'sourceLines'), lineLength: num(shape, 'lineLength') },
    skillsCount: skills.length,
    howToUpdate: HOW_TO_UPDATE_CMD,
  };
}

/**
 * Honest --check validator for BEDROCK-STATUS.json: compares all deterministic fields directly and validates
 * committed benchP50Ms against budgets + live benchmark runs without copying committed timings into expected.
 */
export function checkStatusFreshness(repo: string, hadText: string, deps: SyncMetaDeps = {}): StatusFreshnessResult {
  const reasons: string[] = [];
  if (hadText.trim() === '') return { ok: false, reasons: ['missing or empty BEDROCK-STATUS.json'] };
  if (Buffer.byteLength(hadText, 'utf8') > STATUS_MAX_BYTES) {
    reasons.push(`size ${Buffer.byteLength(hadText, 'utf8')}B exceeds cap ${STATUS_MAX_BYTES}B`);
  }
  let parsed: unknown;
  try {
    parsed = parseJson(hadText);
  } catch {
    return { ok: false, reasons: ['invalid JSON'] };
  }
  if (!isRecord(parsed)) return { ok: false, reasons: ['root value is not a JSON object'] };
  if (hadText !== `${JSON.stringify(parsed, null, 2)}\n`) reasons.push('non-canonical JSON formatting');

  const keys = Object.keys(parsed).toSorted();
  if (keys.join(',') !== STATUS_KEYS.join(',')) reasons.push(`key mismatch: got [${keys.join(', ')}]`);

  const expected = statusOf(repo, false);
  for (const field of ['version', 'grade100', 'skillsCount', 'howToUpdate'] as const) {
    if (parsed[field] !== expected[field]) {
      reasons.push(`${field} drift: committed=${JSON.stringify(parsed[field])} expected=${JSON.stringify(expected[field])}`);
    }
  }
  if (JSON.stringify(parsed['lintBudget']) !== JSON.stringify(expected['lintBudget'])) {
    reasons.push('lintBudget drift');
  }

  const hadBench = parsed['benchP50Ms'];
  if (!isRecord(hadBench)) {
    reasons.push('benchP50Ms is not an object');
    return { ok: false, reasons };
  }
  const benchKeys = Object.keys(hadBench).toSorted();
  if (benchKeys.join(',') !== INNER_BENCH.join(',')) {
    reasons.push(`benchP50Ms keys mismatch: got [${benchKeys.join(', ')}]`);
  }

  const runBench = deps.runBench ?? runBenchmarks;
  const maxDrift = deps.maxDriftRatio ?? 4;
  let liveP50: Record<string, number>;
  let budgets: Budget[];
  try {
    budgets = innerBudgets(repo);
    liveP50 = measureInnerBench(repo, deps.checkRuns ?? 1, runBench);
  } catch (err) {
    reasons.push(err instanceof Error ? err.message : String(err));
    return { ok: false, reasons };
  }

  for (const b of budgets) {
    const committed = hadBench[b.id];
    const live = liveP50[b.id];
    if (typeof committed !== 'number' || !Number.isFinite(committed) || committed <= 0) {
      reasons.push(`benchP50Ms.${b.id} must be a positive finite number`);
      continue;
    }
    if (committed > b.maxP50Ms) {
      reasons.push(`benchP50Ms.${b.id} (${committed}ms) exceeds budget (${b.maxP50Ms}ms)`);
    }
    if (live !== undefined) {
      const upper = Math.max(live * maxDrift, live + 50);
      const lower = live / maxDrift;
      if (committed > upper || committed < lower) {
        reasons.push(`benchP50Ms.${b.id} stale: committed=${committed}ms vs live=${live}ms`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** corpus-index.json with every entry's bytes and sha256 re-read from disk and the totals re-summed. */
export function corpusIndexOf(repo: string): string {
  const idx = readJsonFile(join(repo, INDEX_FILE));
  if (!isRecord(idx) || !Array.isArray(idx['entries'])) throw new Error(`${INDEX_FILE}: no entries array`);
  const entries = idx['entries'].filter(isRecord).map((e) => {
    const body = readFileSync(join(repo, 'corpus', String(e['path'])));
    return Object.assign(e, { bytes: body.length, sha256: sha256(body) });
  });
  const totalBytes = entries.reduce((n, e) => n + e.bytes, 0);
  const totalItems = entries.reduce((n, e) => n + num(e, 'itemCount'), 0);
  return `${JSON.stringify({ ...idx, fileCount: entries.length, totalItems, totalBytes, entries }, null, 1)}\n`;
}

export function runSyncMeta(argv: readonly string[], deps: SyncMetaDeps = {}): number {
  const { values: v } = parseArgs({ args: [...argv], options: { repo: { type: 'string' }, check: { type: 'boolean' } } });
  const repo = resolve(v.repo ?? '.');
  const stale: string[] = [];
  const statusPath = join(repo, STATUS_FILE);

  if (v.check === true) {
    const text = existsSync(statusPath) ? readFileSync(statusPath, 'utf8') : '';
    const fresh = checkStatusFreshness(repo, text, deps);
    if (!fresh.ok) {
      stale.push(STATUS_FILE);
      for (const r of fresh.reasons) process.stdout.write(`  reason: ${r}\n`);
    }
  } else {
    const status = statusOf(repo, true, deps.runBench);
    const text = `${JSON.stringify(status, null, 2)}\n`;
    if (Buffer.byteLength(text) > STATUS_MAX_BYTES) {
      throw new Error(`${STATUS_FILE} is ${Buffer.byteLength(text)} bytes, cap ${STATUS_MAX_BYTES}`);
    }
    writeFileSync(statusPath, text);
  }
  const index = corpusIndexOf(repo);
  if (readFileSync(join(repo, INDEX_FILE), 'utf8') !== index) {
    if (v.check === true) stale.push(INDEX_FILE);
    else writeFileSync(join(repo, INDEX_FILE), index);
  }
  if (!checkOrWriteRepoMap(repo, v.check === true ? 'check' : 'write').ok) stale.push('REPO-MAP.md');
  for (const f of stale) process.stdout.write(`STALE ${f}: run node bin/siso-sync-meta.ts\n`);
  process.stdout.write(`${stale.length === 0 ? 'PASS' : 'FAIL'} siso-sync-meta: ${STATUS_FILE}, ${INDEX_FILE}, REPO-MAP.md\n`);
  return stale.length === 0 ? 0 : 1;
}
