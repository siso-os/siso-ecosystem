// SPDX-License-Identifier: MIT
// Universal zero-dep CI test timing parser, cost-table updater, and LPT shard skew predictor.
// Parses siso-test PASS logs, TAP / node --test, Vitest JSON, Python unittest/pytest/ci-run output, and cost-map JSON.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isRecord, parseJson, readJsonOrNull, writeFileWhole } from '../contract/contract.api.ts';

export const DEFAULT_UNKNOWN_MS = 1000;
export const DEFAULT_COST_TABLE = 'packages/testloop/test-costs.json';

export type MergeMode = 'direct' | 'ema';

export interface MergeCostsOptions {
  readonly mode?: MergeMode;
  readonly alpha?: number;
  readonly monotonic?: boolean;
  readonly minMs?: number;
  readonly seedUnknownMs?: number;
  readonly discoveredFiles?: readonly string[];
  readonly pruneMissing?: boolean;
}

export interface ShardSkewReport {
  readonly shards: number;
  readonly totalFiles: number;
  readonly coveredFiles: number;
  readonly uncoveredFiles: number;
  readonly coveragePct: number;
  readonly totalMs: number;
  readonly shardLoadsMs: readonly number[];
  readonly minShardMs: number;
  readonly maxShardMs: number;
  readonly meanShardMs: number;
  readonly skewRatio: number;
  readonly maxToMinRatio: number;
  readonly topHeavy: readonly { readonly file: string; readonly ms: number }[];
}

export interface UpdateCostsResult {
  readonly tablePath: string;
  readonly costs: Readonly<Record<string, number>>;
  readonly parsedSamples: number;
  readonly matchedFiles: number;
  readonly beforeSkew: ShardSkewReport;
  readonly afterSkew: ShardSkewReport;
}

const SKIP_DIRS = new Set([
  '.git', '.out', 'node_modules', 'dist', 'build', 'target', 'vendor', 'scratch', '__pycache__', '.venv', 'venv', 'fixtures',
]);
const TEST_FILE_RX = /(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py|rs)$|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/;

export function normalizeTestPath(raw: string, repoRoot?: string): string {
  let clean = raw.trim().replace(/^['"`]|['"`]$/g, '').replaceAll('\\', '/');
  if (repoRoot) {
    const absRoot = resolve(repoRoot).replaceAll('\\', '/').replace(/\/+$/, '');
    if (clean.startsWith(`${absRoot}/`)) clean = clean.slice(absRoot.length + 1);
  }
  clean = clean.replace(/^\.\//, '').replace(/::.*$/, '');
  return clean;
}

const ANSI_RX = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');

function resolveKnownPath(raw: string, known: ReadonlySet<string>, repoRoot?: string): string {
  let candidate = normalizeTestPath(raw, repoRoot);
  if (known.size === 0 || known.has(candidate)) return candidate;
  while (candidate.includes('/')) {
    candidate = candidate.slice(candidate.indexOf('/') + 1);
    if (known.has(candidate)) return candidate;
  }
  return normalizeTestPath(raw, repoRoot);
}

function addSample(map: Map<string, number[]>, rawPath: string, ms: number, known: ReadonlySet<string>, repoRoot?: string): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const clean = resolveKnownPath(rawPath, known, repoRoot);
  if (!clean || (known.size > 0 && !known.has(clean))) return;
  const rounded = Math.max(1, Math.round(ms));
  const list = map.get(clean);
  if (list) list.push(rounded);
  else map.set(clean, [rounded]);
}

function parseJsonTimings(text: string, samples: Map<string, number[]>, known: ReadonlySet<string>, repoRoot?: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return false;
  let doc: unknown;
  try {
    doc = parseJson(trimmed);
  } catch {
    return false;
  }
  if (!isRecord(doc)) return false;
  // Vitest / Jest JSON format: { testResults: [{ name, startTime, endTime, duration, status }] }
  if (Array.isArray(doc['testResults'])) {
    let found = false;
    for (const entry of doc['testResults']) {
      if (!isRecord(entry) || typeof entry['name'] !== 'string') continue;
      if (entry['status'] === 'failed') continue;
      const dur = typeof entry['duration'] === 'number'
        ? entry['duration']
        : (typeof entry['startTime'] === 'number' && typeof entry['endTime'] === 'number'
            ? entry['endTime'] - entry['startTime']
            : Number.NaN);
      if (Number.isFinite(dur) && dur > 0) {
        addSample(samples, entry['name'], dur, known, repoRoot);
        found = true;
      }
    }
    return found;
  }
  // Plain cost-map JSON format: { "path/to/a.test.ts": 1234 }
  let found = false;
  for (const [k, v] of Object.entries(doc)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && TEST_FILE_RX.test(k)) {
      addSample(samples, k, v, known, repoRoot);
      found = true;
    }
  }
  return found;
}

function toMs(value: string, unit: string | undefined): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return Number.NaN;
  return unit?.toLowerCase() === 's' ? n * 1000 : n;
}

function looksLikeTestFile(token: string): boolean {
  return TEST_FILE_RX.test(token.replace(/::.*$/, ''));
}

/** Parse one or more test timing logs across siso-test, TAP, node --test, Vitest JSON, and Python unittest/pytest/ci-run. */
export function parseTimings(
  inputs: readonly string[],
  knownFiles: readonly string[] = [],
  repoRoot?: string,
): Record<string, number> {
  const known = new Set(knownFiles.map((f) => normalizeTestPath(f)));
  const samples = new Map<string, number[]>();

  for (const raw of inputs) {
    if (parseJsonTimings(raw, samples, known, repoRoot)) continue;
    const lines = raw.split(/\r?\n/);
    let pendingTapFile: string | null = null;
    let inTapYaml = false;
    let currentPyFile: string | null = null;

    for (const rawLine of lines) {
      // Strip optional GitHub Actions ISO timestamp prefix and ANSI escapes.
      const line = rawLine.replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, '').replace(ANSI_RX, '');

      // 1) siso-test / ci-run PASS lines: "PASS path/to/file.test.ts 1234 ms" or "[PASS] path/test_a.py (1.23s)"
      const passMs = /(?:^|\s)(?:\[PASS\]|PASS)\s+(\S+)\s+\(?(\d+(?:\.\d+)?)\s*(ms|s)\)?\b/i.exec(line);
      if (passMs?.[1] && passMs[2] && looksLikeTestFile(passMs[1])) {
        addSample(samples, passMs[1], toMs(passMs[2], passMs[3]), known, repoRoot);
        continue;
      }

      // 2) TAP v13/v14 file line: "ok 1 - path/to/file.test.ts" (+ optional inline "# time=123ms")
      const tapOk = /^ok\s+\d+\s+(?:-\s+)?(\S+?)(?:\s+#\s*time=(\d+(?:\.\d+)?)\s*(ms|s))?\s*$/i.exec(line.trim());
      if (tapOk?.[1] && looksLikeTestFile(tapOk[1])) {
        if (tapOk[2]) {
          addSample(samples, tapOk[1], toMs(tapOk[2], tapOk[3]), known, repoRoot);
          pendingTapFile = null;
        } else {
          pendingTapFile = tapOk[1];
        }
        inTapYaml = false;
        continue;
      }
      if (pendingTapFile) {
        const trimmed = line.trim();
        if (trimmed === '---') {
          inTapYaml = true;
          continue;
        }
        if (inTapYaml && trimmed === '...') {
          pendingTapFile = null;
          inTapYaml = false;
          continue;
        }
        if (inTapYaml) {
          const dur = /^duration_ms:\s*(\d+(?:\.\d+)?)\b/.exec(trimmed);
          if (dur?.[1]) {
            addSample(samples, pendingTapFile, Number(dur[1]), known, repoRoot);
            pendingTapFile = null;
            inTapYaml = false;
            continue;
          }
        }
      }

      // 3) node --test spec reporter: "✔ path/to/file.test.ts (123.45ms)"
      const spec = /^[✔✓]\s+(\S+)\s+\((\d+(?:\.\d+)?)\s*(ms|s)\)\s*$/.exec(line.trim());
      if (spec?.[1] && spec[2] && looksLikeTestFile(spec[1])) {
        addSample(samples, spec[1], toMs(spec[2], spec[3]), known, repoRoot);
        continue;
      }

      // 4) pytest --durations / ci-run python timing: "1.23s call path/to/test_a.py::test_x"
      const pytest = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)\s+(?:call|setup|teardown)\s+(\S+)/.exec(line);
      if (pytest?.[1] && pytest[3] && looksLikeTestFile(pytest[3])) {
        addSample(samples, pytest[3], toMs(pytest[1], pytest[2]), known, repoRoot);
        continue;
      }

      // 5) Python unittest summary / ci-run block:
      //    header "=== path/to/test_a.py ===" or "RUN path/to/test_a.py" followed by "Ran N tests in 1.234s"
      //    or inline "path/to/test_a.py ... ok (0.42s)" / "ok path/to/test_a.py (0.42s)"
      const pyInline = /^(?:ok\s+)?(\S+?\.(?:py|test\.[cm]?[jt]sx?))\s+(?:\.\.\.\s*ok\s+)?\((\d+(?:\.\d+)?)\s*(ms|s)\)\s*$/i.exec(line.trim());
      if (pyInline?.[1] && pyInline[2] && looksLikeTestFile(pyInline[1])) {
        addSample(samples, pyInline[1], toMs(pyInline[2], pyInline[3]), known, repoRoot);
        continue;
      }
      const pyHeader = /^(?:===|RUN|>>>)\s+(\S+\.py)\b/.exec(line.trim());
      if (pyHeader?.[1] && looksLikeTestFile(pyHeader[1])) {
        currentPyFile = pyHeader[1];
        continue;
      }
      const pyRan = /^Ran\s+\d+\s+tests?\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/.exec(line.trim());
      if (pyRan?.[1] && currentPyFile) {
        addSample(samples, currentPyFile, toMs(pyRan[1], pyRan[2]), known, repoRoot);
        currentPyFile = null;
      }
    }
  }

  const out: [string, number][] = [];
  for (const [file, list] of samples) {
    const sorted = list.toSorted((a, b) => a - b);
    const med = sorted[sorted.length >> 1] ?? 1;
    out.push([file, med]);
  }
  return Object.fromEntries(out.toSorted(([a], [b]) => a.localeCompare(b)));
}

/** Deterministically merge measured timings into an existing cost table (sorted keys, optional EMA/monotonic/seed). */
export function mergeCosts(
  existing: Readonly<Record<string, number>>,
  measured: Readonly<Record<string, number>>,
  options: MergeCostsOptions = {},
): Record<string, number> {
  const mode = options.mode ?? 'direct';
  const alpha = options.alpha ?? 0.5;
  const monotonic = options.monotonic === true;
  const minMs = options.minMs ?? 1;
  const discovered = options.discoveredFiles ? new Set(options.discoveredFiles.map((f) => normalizeTestPath(f))) : null;

  const merged = new Map<string, number>();
  for (const [file, ms] of Object.entries(existing)) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) continue;
    const clean = normalizeTestPath(file);
    if (options.pruneMissing && discovered && !discovered.has(clean)) continue;
    merged.set(clean, Math.max(1, Math.round(ms)));
  }

  for (const [file, ms] of Object.entries(measured)) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) continue;
    const clean = normalizeTestPath(file);
    if (options.pruneMissing && discovered && !discovered.has(clean)) continue;
    const prev = merged.get(clean);
    let next = Math.round(ms);
    if (prev !== undefined && mode === 'ema') {
      next = Math.round(alpha * ms + (1 - alpha) * prev);
    }
    if (prev !== undefined && monotonic) {
      next = Math.max(prev, next);
    }
    merged.set(clean, Math.max(1, next));
  }

  if (options.seedUnknownMs !== undefined && discovered) {
    const seed = Math.max(1, Math.round(options.seedUnknownMs));
    for (const file of discovered) {
      if (!merged.has(file)) merged.set(file, seed);
    }
  }

  const entries = [...merged.entries()]
    .filter(([, ms]) => ms >= minMs)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

/** Predict LPT shard loads and skew ratio for a list of test files under a cost table. */
export function predictLptSkew(
  files: readonly string[],
  costs: Readonly<Record<string, number>>,
  shards: number,
  unknownMs = DEFAULT_UNKNOWN_MS,
): ShardSkewReport {
  const count = Math.max(1, Math.floor(shards));
  const unique = [...new Set(files.map((f) => normalizeTestPath(f)))].toSorted();
  const costOf = (file: string): number => {
    const val = costs[file];
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : unknownMs;
  };
  let coveredFiles = 0;
  for (const file of unique) {
    const val = costs[file];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) coveredFiles += 1;
  }
  const bins = Array.from({ length: count }, () => 0);
  const weighted = unique.map((file) => ({ file, ms: costOf(file) })).toSorted((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
  for (const item of weighted) {
    let minIdx = 0;
    for (let i = 1; i < bins.length; i += 1) {
      if ((bins[i] ?? 0) < (bins[minIdx] ?? 0)) minIdx = i;
    }
    bins[minIdx] = (bins[minIdx] ?? 0) + item.ms;
  }
  const totalMs = bins.reduce((a, b) => a + b, 0);
  const minShardMs = bins.length > 0 ? Math.min(...bins) : 0;
  const maxShardMs = bins.length > 0 ? Math.max(...bins) : 0;
  const meanShardMs = bins.length > 0 ? totalMs / bins.length : 0;
  const skewRatio = meanShardMs > 0 ? Number((maxShardMs / meanShardMs).toFixed(3)) : 1;
  const maxToMinRatio = minShardMs > 0 ? Number((maxShardMs / minShardMs).toFixed(3)) : 1;
  const totalFiles = unique.length;
  const uncoveredFiles = totalFiles - coveredFiles;
  const coveragePct = totalFiles > 0 ? Number(((coveredFiles / totalFiles) * 100).toFixed(1)) : 100;
  return {
    shards: count,
    totalFiles,
    coveredFiles,
    uncoveredFiles,
    coveragePct,
    totalMs,
    shardLoadsMs: bins,
    minShardMs,
    maxShardMs,
    meanShardMs: Math.round(meanShardMs),
    skewRatio,
    maxToMinRatio,
    topHeavy: weighted.slice(0, 10),
  };
}

/** Discover test files in a repository (TS/JS/Python/Go/Rust test conventions), skipping build/fixture dirs. */
export function discoverRepoTests(repo: string): string[] {
  const root = resolve(repo);
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.agents') continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(root, join(dir, entry.name)).replaceAll('\\', '/');
      if (TEST_FILE_RX.test(rel)) found.push(rel);
    }
  };
  walk(root);
  return found.toSorted();
}

export function resolveCostTablePath(repo: string, explicit?: string): string {
  if (explicit) return resolve(repo, explicit);
  const bedrockPath = join(resolve(repo), DEFAULT_COST_TABLE);
  if (existsSync(bedrockPath)) return bedrockPath;
  return join(resolve(repo), 'test-costs.json');
}

export function loadCostTable(tablePath: string): Record<string, number> {
  const raw = readJsonOrNull(tablePath);
  if (!isRecord(raw)) return {};
  const out: [string, number][] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out.push([normalizeTestPath(k), Math.round(v)]);
  }
  return Object.fromEntries(out.toSorted(([a], [b]) => a.localeCompare(b)));
}

export interface UpdateCostsOptions extends MergeCostsOptions {
  readonly repo: string;
  readonly table?: string;
  readonly logFiles?: readonly string[];
  readonly logTexts?: readonly string[];
  readonly shards?: number;
  readonly write?: boolean;
}

export function updateCostsTable(options: UpdateCostsOptions): UpdateCostsResult {
  const repo = resolve(options.repo);
  const tablePath = resolveCostTablePath(repo, options.table);
  const existing = loadCostTable(tablePath);
  const discovered = options.discoveredFiles ? [...options.discoveredFiles] : discoverRepoTests(repo);
  const texts = [
    ...(options.logTexts ?? []),
    ...(options.logFiles ?? []).map((file) => readFileSync(file, 'utf8')),
  ];
  const measured = texts.length > 0 ? parseTimings(texts, discovered, repo) : {};
  const shards = options.shards ?? 8;
  const beforeSkew = predictLptSkew(discovered, existing, shards);
  const next = mergeCosts(existing, measured, { ...options, discoveredFiles: discovered });
  const afterSkew = predictLptSkew(discovered, next, shards);
  if (options.write) {
    writeFileWhole(tablePath, `${JSON.stringify(next, null, 2)}\n`);
  }
  return {
    tablePath,
    costs: next,
    parsedSamples: Object.keys(measured).length,
    matchedFiles: Object.keys(measured).length,
    beforeSkew,
    afterSkew,
  };
}
