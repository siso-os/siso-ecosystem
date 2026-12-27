// Monotonic tighten-only benchmark ratchet engine for infra, NAT bandwidth, CI flow, cache hit, and conflict-magnet metrics.
// Zero external runtime dependencies: node:* built-ins, contract JSON/write helpers, and bench category metadata only.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isRecord, parseJson, writeFileWhole } from '../contract/contract.api.ts';
import { isRatchetCategory, units } from './categories.ts';
import type { RatchetCategory, TelemetryRecipe, TelemetrySource, Unit } from './categories.ts';

export const RATCHET_SCHEMA = 'siso.bench-ratchet/1' as const;
export type RatchetDirection = 'lower' | 'higher';
export type RatchetMode = 'repo' | 'telemetry';
export type RatchetStatus = 'improved' | 'steady' | 'regressed';
export type RatchetMetricStatus = RatchetStatus | 'skipped';

export interface RatchetEntry {
  readonly category: RatchetCategory; readonly unit: Unit; readonly direction: RatchetDirection; readonly mode: RatchetMode;
  readonly tolerancePct: number; readonly baseline: number; readonly currentBest: number;
  readonly target10x: number; readonly target100x: number; readonly source: string; readonly recipe?: TelemetryRecipe;
}
export interface MonolithProbe { readonly metric: string; readonly path: string; readonly required?: boolean }
export interface RegexNumberProbe {
  readonly metric: string; readonly path: string; readonly pattern: string; readonly missingValue?: number; readonly required?: boolean;
}
export interface PatternCountTarget { readonly path: string; readonly pattern: string; readonly required?: boolean }
export interface PatternCountProbe { readonly metric: string; readonly targets: readonly PatternCountTarget[] }
export interface TriggerProbe { readonly metric: string; readonly path: string; readonly pattern: string; readonly required?: boolean }
export interface RepoProbeConfig {
  readonly monolithPaths?: readonly MonolithProbe[];
  readonly settleDelay?: RegexNumberProbe;
  readonly migrationLists?: PatternCountProbe;
  readonly globalFullTrigger?: TriggerProbe;
}
export interface RatchetRegistry {
  readonly schema: typeof RATCHET_SCHEMA; readonly capturedAt: string; readonly notes: string;
  readonly probes?: RepoProbeConfig; readonly benchmarks: Readonly<Record<string, RatchetEntry>>;
}
export interface RatchetEvaluation {
  readonly ok: boolean; readonly statuses: Readonly<Record<string, RatchetMetricStatus>>;
  readonly regressions: readonly string[]; readonly measured: Readonly<Record<string, number>>; readonly next: RatchetRegistry;
}

const DEFAULT_NAT_MILLIS_PER_GB = 36; // 0.036 GBP/GB in integer thousandths per GB
const TELEMETRY_SOURCES: readonly TelemetrySource[] = ['spend', 'checks', 'truth'];
const isUnit = (x: unknown): x is Unit => typeof x === 'string' && units.some((u) => u === x);
const isTelemetrySource = (x: unknown): x is TelemetrySource => typeof x === 'string' && TELEMETRY_SOURCES.some((s) => s === x);
const round1 = (v: number): number => Math.round(v * 10) / 10;
const round2 = (v: number): number => Math.round(v * 100) / 100;

function nonNeg(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${label}: expected finite number >= 0`);
  return value;
}
function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label}: expected non-empty string`);
  return value;
}
function optBool(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${label}: expected boolean`);
  return value;
}
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const lo = sorted[mid - 1], hi = sorted[mid];
  return lo !== undefined && hi !== undefined ? (lo + hi) / 2 : null;
}
function compilePattern(pattern: string, label: string): RegExp {
  try { return new RegExp(pattern); }
  catch (e: unknown) { throw new Error(`${label}: invalid regex (${e instanceof Error ? e.message : String(e)})`, { cause: e }); }
}
function resolveContained(root: string, relPath: string, label: string): string {
  const base = resolve(root), full = resolve(base, relPath), rel = relative(base, full);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${label}: path escapes repo root (${relPath})`);
  return full;
}
function readRepoFile(root: string, relPath: string, required: boolean, label: string): string | null {
  const full = resolveContained(root, relPath, label);
  if (!existsSync(full)) {
    if (required) throw new Error(`${label}: missing required file ${relPath}`);
    return null;
  }
  if (!statSync(full).isFile()) throw new Error(`${label}: target ${relPath} is not a regular file`);
  return readFileSync(full, 'utf8');
}

function parseProbes(value: unknown): RepoProbeConfig {
  if (!isRecord(value)) throw new Error('probes: expected an object');
  let monolithPaths: MonolithProbe[] | undefined;
  if (value['monolithPaths'] !== undefined) {
    if (!Array.isArray(value['monolithPaths'])) throw new Error('probes.monolithPaths: expected an array');
    monolithPaths = value['monolithPaths'].map((item: unknown, i: number): MonolithProbe => {
      if (!isRecord(item)) throw new Error(`probes.monolithPaths[${i}]: expected an object`);
      const required = optBool(item['required'], `probes.monolithPaths[${i}].required`);
      return { metric: nonEmpty(item['metric'], `probes.monolithPaths[${i}].metric`), path: nonEmpty(item['path'], `probes.monolithPaths[${i}].path`),
        ...(required !== undefined ? { required } : {}) };
    });
  }
  let settleDelay: RegexNumberProbe | undefined;
  if (value['settleDelay'] !== undefined) {
    const s = value['settleDelay'];
    if (!isRecord(s)) throw new Error('probes.settleDelay: expected an object');
    const required = optBool(s['required'], 'probes.settleDelay.required');
    const missingValue = s['missingValue'] === undefined ? undefined : nonNeg(s['missingValue'], 'probes.settleDelay.missingValue');
    settleDelay = { metric: nonEmpty(s['metric'], 'probes.settleDelay.metric'), path: nonEmpty(s['path'], 'probes.settleDelay.path'),
      pattern: nonEmpty(s['pattern'], 'probes.settleDelay.pattern'),
      ...(missingValue !== undefined ? { missingValue } : {}), ...(required !== undefined ? { required } : {}) };
  }
  let migrationLists: PatternCountProbe | undefined;
  if (value['migrationLists'] !== undefined) {
    const m = value['migrationLists'];
    if (!isRecord(m) || !Array.isArray(m['targets'])) throw new Error('probes.migrationLists: expected object with targets array');
    const targets = m['targets'].map((item: unknown, i: number): PatternCountTarget => {
      if (!isRecord(item)) throw new Error(`probes.migrationLists.targets[${i}]: expected an object`);
      const required = optBool(item['required'], `probes.migrationLists.targets[${i}].required`);
      return { path: nonEmpty(item['path'], `probes.migrationLists.targets[${i}].path`),
        pattern: nonEmpty(item['pattern'], `probes.migrationLists.targets[${i}].pattern`), ...(required !== undefined ? { required } : {}) };
    });
    migrationLists = { metric: nonEmpty(m['metric'], 'probes.migrationLists.metric'), targets };
  }
  let globalFullTrigger: TriggerProbe | undefined;
  if (value['globalFullTrigger'] !== undefined) {
    const g = value['globalFullTrigger'];
    if (!isRecord(g)) throw new Error('probes.globalFullTrigger: expected an object');
    const required = optBool(g['required'], 'probes.globalFullTrigger.required');
    globalFullTrigger = { metric: nonEmpty(g['metric'], 'probes.globalFullTrigger.metric'), path: nonEmpty(g['path'], 'probes.globalFullTrigger.path'),
      pattern: nonEmpty(g['pattern'], 'probes.globalFullTrigger.pattern'), ...(required !== undefined ? { required } : {}) };
  }
  return { ...(monolithPaths !== undefined ? { monolithPaths } : {}), ...(settleDelay !== undefined ? { settleDelay } : {}),
    ...(migrationLists !== undefined ? { migrationLists } : {}), ...(globalFullTrigger !== undefined ? { globalFullTrigger } : {}) };
}

function parseEntry(id: string, value: unknown): RatchetEntry {
  if (!isRecord(value)) throw new Error(`benchmark ${id}: expected an object`);
  const cat = value['category'], unit = value['unit'], direction = value['direction'], mode = value['mode'];
  if (!isRatchetCategory(cat)) throw new Error(`benchmark ${id}: unknown category ${String(cat)}`);
  if (!isUnit(unit)) throw new Error(`benchmark ${id}: unknown unit ${String(unit)}`);
  if (direction !== 'lower' && direction !== 'higher') throw new Error(`benchmark ${id}: direction must be lower or higher`);
  if (mode !== 'repo' && mode !== 'telemetry') throw new Error(`benchmark ${id}: mode must be repo or telemetry`);
  let recipe: TelemetryRecipe | undefined;
  if (value['recipe'] !== undefined) {
    const r = value['recipe'];
    if (!isRecord(r) || r['kind'] !== 'telemetry' || !isTelemetrySource(r['source'])) {
      throw new Error(`benchmark ${id}: recipe must be a telemetry recipe`);
    }
    recipe = { kind: 'telemetry', source: r['source'], metric: nonEmpty(r['metric'], `benchmark ${id}.recipe.metric`) };
  }
  return {
    category: cat, unit, direction, mode,
    tolerancePct: nonNeg(value['tolerancePct'], `benchmark ${id}.tolerancePct`),
    baseline: nonNeg(value['baseline'], `benchmark ${id}.baseline`),
    currentBest: nonNeg(value['currentBest'], `benchmark ${id}.currentBest`),
    target10x: nonNeg(value['target10x'], `benchmark ${id}.target10x`),
    target100x: nonNeg(value['target100x'], `benchmark ${id}.target100x`),
    source: nonEmpty(value['source'], `benchmark ${id}.source`),
    ...(recipe !== undefined ? { recipe } : {}),
  };
}

/** Validate and narrow a `siso.bench-ratchet/1` registry document. */
export function parseRatchetRegistry(value: unknown): RatchetRegistry {
  if (!isRecord(value) || value['schema'] !== RATCHET_SCHEMA) throw new Error(`ratchet registry: schema must be ${RATCHET_SCHEMA}`);
  const capturedAt = nonEmpty(value['capturedAt'], 'ratchet.capturedAt'), notes = nonEmpty(value['notes'], 'ratchet.notes');
  const rawBench = value['benchmarks'];
  if (!isRecord(rawBench)) throw new Error('ratchet.benchmarks: expected an object');
  const keys = Object.keys(rawBench);
  if (keys.length === 0) throw new Error('ratchet.benchmarks: must contain at least one metric');
  const benchmarks: Record<string, RatchetEntry> = {};
  for (const id of keys) benchmarks[id] = parseEntry(id, rawBench[id]);
  const probes = value['probes'] === undefined ? undefined : parseProbes(value['probes']);
  return { schema: RATCHET_SCHEMA, capturedAt, notes, ...(probes !== undefined ? { probes } : {}), benchmarks };
}

export function loadRatchetRegistry(path: string): RatchetRegistry {
  return parseRatchetRegistry(parseJson(readFileSync(path, 'utf8')));
}

export function saveRatchetRegistry(path: string, registry: RatchetRegistry): void {
  writeFileWhole(path, `${JSON.stringify(registry, null, 2)}\n`);
}

/** Pure comparator against `entry.currentBest` with directional tolerance band. */
export function compareRatchet(entry: RatchetEntry, measured: number): RatchetStatus {
  const value = nonNeg(measured, 'measured'), best = nonNeg(entry.currentBest, 'entry.currentBest');
  const tol = nonNeg(entry.tolerancePct, 'entry.tolerancePct') / 100;
  if (entry.direction === 'lower') {
    if (value < best) return 'improved';
    return value > best * (1 + tol) ? 'regressed' : 'steady';
  }
  if (value > best) return 'improved';
  return value < best * (1 - tol) ? 'regressed' : 'steady';
}

/** Monotonic tighten-only ratchet update: improves `currentBest` on wins, never loosens on noise or regression. */
export function updateRatchet(entry: RatchetEntry, measured: number): RatchetEntry {
  const value = nonNeg(measured, 'measured');
  const nextBest = entry.direction === 'lower' ? Math.min(entry.currentBest, value) : Math.max(entry.currentBest, value);
  return nextBest === entry.currentBest ? entry : { ...entry, currentBest: nextBest };
}

/** Evaluate all registry entries: missing `repo` metrics fail closed; missing optional `telemetry` metrics skip cleanly. */
export function evaluateRatchet(registry: RatchetRegistry, measured: Readonly<Record<string, number>>): RatchetEvaluation {
  const regressions: string[] = [], statuses: Record<string, RatchetMetricStatus> = {}, nextBenchmarks: Record<string, RatchetEntry> = {};
  for (const [id, entry] of Object.entries(registry.benchmarks)) {
    const value = measured[id];
    if (value === undefined) {
      if (entry.mode === 'repo') { statuses[id] = 'regressed'; regressions.push(`${id}: missing mandatory repo probe measurement`); }
      else statuses[id] = 'skipped';
      nextBenchmarks[id] = entry;
      continue;
    }
    const status = compareRatchet(entry, value);
    statuses[id] = status;
    if (status === 'regressed') {
      const op = entry.direction === 'lower' ? '>' : '<', sign = entry.direction === 'lower' ? '+' : '-';
      regressions.push(`${id}: ${value} ${entry.unit} ${op} ${entry.currentBest} ${sign} ${entry.tolerancePct}% (target100x=${entry.target100x})`);
    }
    nextBenchmarks[id] = updateRatchet(entry, value);
  }
  return { ok: regressions.length === 0, statuses, regressions, measured, next: { ...registry, benchmarks: nextBenchmarks } };
}

/** Zero-network repo structural probes. Fails closed on invalid regex, path escape, non-file target, or missing required file. */
export function probeRepoMetrics(root: string, config?: RepoProbeConfig): Record<string, number> {
  const out: Record<string, number> = {};
  if (config === undefined) return out;
  for (const probe of config.monolithPaths ?? []) {
    const full = resolveContained(root, probe.path, `monolith probe ${probe.metric}`);
    if (!existsSync(full)) {
      if (probe.required === true) throw new Error(`monolith probe ${probe.metric}: missing required file ${probe.path}`);
      out[probe.metric] = 0;
      continue;
    }
    const st = statSync(full);
    if (!st.isFile()) throw new Error(`monolith probe ${probe.metric}: ${probe.path} is not a regular file`);
    out[probe.metric] = st.size;
  }
  if (config.settleDelay !== undefined) {
    const s = config.settleDelay, re = compilePattern(s.pattern, `settle probe ${s.metric}`);
    const text = readRepoFile(root, s.path, s.required === true, `settle probe ${s.metric}`);
    const m = text === null ? null : re.exec(text);
    if (m === null) {
      out[s.metric] = s.missingValue ?? 0;
    } else {
      const raw = (m[1] ?? m[0]).replaceAll('_', ''), n = Number(raw);
      if (!Number.isFinite(n) || n < 0) throw new Error(`settle probe ${s.metric}: non-numeric capture "${raw}"`);
      out[s.metric] = n;
    }
  }
  if (config.migrationLists !== undefined) {
    let matched = 0;
    for (const target of config.migrationLists.targets) {
      const re = compilePattern(target.pattern, `migration probe ${config.migrationLists.metric}`);
      const text = readRepoFile(root, target.path, target.required === true, `migration probe ${config.migrationLists.metric}`);
      if (text !== null && re.test(text)) matched += 1;
    }
    out[config.migrationLists.metric] = matched;
  }
  if (config.globalFullTrigger !== undefined) {
    const g = config.globalFullTrigger, re = compilePattern(g.pattern, `trigger probe ${g.metric}`);
    const text = readRepoFile(root, g.path, g.required === true, `trigger probe ${g.metric}`);
    out[g.metric] = text !== null && re.test(text) ? 1 : 0;
  }
  return out;
}

function readOptionalFile(path: string): string | null {
  if (!existsSync(path)) return null;
  if (!statSync(path).isFile()) throw new Error(`telemetry file is not a regular file: ${path}`);
  return readFileSync(path, 'utf8');
}
function latestFullDayKey(days: Record<string, unknown>): string | null {
  const keys = Object.keys(days).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return keys.length === 0 ? null : (keys.length >= 2 ? (keys[keys.length - 2] ?? null) : (keys[keys.length - 1] ?? null));
}

function ingestSpend(raw: string, out: Record<string, number>): void {
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) throw new Error('spend.json: expected a JSON object');
  const days = isRecord(parsed['days']) ? parsed['days'] : {}, net = isRecord(parsed['net']) ? parsed['net'] : {};
  const boots = isRecord(parsed['boots']) ? parsed['boots'] : {};
  const tariffRaw = Number(parsed['natGbpPerGb'] ?? NaN);
  const tariffMillis = Number.isFinite(tariffRaw) && tariffRaw > 0 ? tariffRaw * 1000 : DEFAULT_NAT_MILLIS_PER_GB;
  const day = latestFullDayKey({ ...days, ...net });
  if (day !== null) {
    const computeVal = Number(days[day] ?? 0), egressVal = Number(net[day] ?? 0);
    if (Number.isFinite(egressVal) && egressVal >= 0) {
      const natGb = (egressVal * 1000) / tariffMillis;
      out['net.cloud_nat_gb_per_day'] = round2(natGb);
      const dayBoots = Number(boots[day] ?? NaN);
      if (Number.isFinite(dayBoots) && dayBoots > 0) out['net.cloud_nat_gb_per_boot'] = round2(natGb / dayBoots);
    }
    if (Number.isFinite(computeVal + egressVal) && computeVal + egressVal >= 0) out['net.cloud_spend_gbp_per_day'] = round2(computeVal + egressVal);
  }
  const directBoot = Number(parsed['natGbPerBoot'] ?? NaN);
  if (Number.isFinite(directBoot) && directBoot >= 0) out['net.cloud_nat_gb_per_boot'] = round2(directBoot);
}

function ingestChecks(raw: string, out: Record<string, number>): void {
  const lines = raw.trim().split('\n').filter((l) => l.trim() !== '').slice(-200);
  if (lines.length === 0) return;
  const rows: Record<string, unknown>[] = lines.map((line) => {
    const v = parseJson(line);
    if (!isRecord(v)) throw new Error('checks.jsonl: every line must be a JSON object');
    return v;
  });
  let failed = 0, casHits = 0, casTotal = 0, staticWithHits = 0, staticRows = 0;
  const readyToMerged: number[] = [], firstGreenToMerged: number[] = [];
  for (const r of rows) {
    if (r['ok'] === false || r['status'] === 'fail') failed += 1;
    const h = Number(r['testCasHits'] ?? NaN), m = Number(r['testCasMisses'] ?? NaN);
    if (Number.isFinite(h) && Number.isFinite(m) && h >= 0 && m >= 0 && h + m > 0) { casHits += h; casTotal += h + m; }
    const sh = Number(r['staticCacheHits'] ?? NaN);
    if (Number.isFinite(sh) && sh >= 0) { staticRows += 1; if (sh > 0) staticWithHits += 1; }
    const rtm = Number(r['readyToMergedS'] ?? NaN), fgm = Number(r['firstGreenToMergedS'] ?? NaN);
    if (Number.isFinite(rtm) && rtm >= 0) readyToMerged.push(rtm);
    if (Number.isFinite(fgm) && fgm >= 0) firstGreenToMerged.push(fgm);
  }
  out['ci.remote_fail_waste_pct'] = round1((failed / rows.length) * 100);
  if (casTotal > 0) out['ci.test_cas_hit_pct'] = round1((casHits / casTotal) * 100);
  if (staticRows > 0) out['ci.static_cache_hit_pct'] = round1((staticWithHits / staticRows) * 100);
  const rtmP50 = medianOf(readyToMerged), fgmP50 = medianOf(firstGreenToMerged);
  if (rtmP50 !== null) out['ci.ready_to_merged_p50_s'] = Math.round(rtmP50);
  if (fgmP50 !== null) out['ci.first_green_to_merged_p50_s'] = Math.round(fgmP50);
}

function ingestTruth(raw: string, out: Record<string, number>): void {
  const truth = parseJson(raw);
  if (!isRecord(truth)) throw new Error('truth.json: expected a JSON object');
  const wallMs = Number(truth['elapsedMs'] ?? NaN);
  if (Number.isFinite(wallMs) && wallMs >= 0) out['ops.truth_ledger_wall_ms'] = Math.round(wallMs);
  const leases = isRecord(truth['leases']) ? truth['leases'] : {};
  const split = Number(leases['splitSlugCount'] ?? NaN);
  if (Number.isFinite(split) && split >= 0) out['ops.split_lease_slug_count'] = split;
  const prs = isRecord(truth['prs']) ? truth['prs'] : {};
  const conflictPct = Number(prs['conflictRatePct'] ?? truth['prConflictRatePct'] ?? NaN);
  if (Number.isFinite(conflictPct) && conflictPct >= 0) out['repo.pr_conflict_rate_pct'] = round1(conflictPct);
}

/** Optional ingestion of generic `spend.json`, `checks.jsonl`, and `truth.json` telemetry files. */
export function loadTelemetryMetrics(telemetryDir: string): Record<string, number> {
  const out: Record<string, number> = {};
  const spendRaw = readOptionalFile(join(telemetryDir, 'spend.json'));
  if (spendRaw !== null) ingestSpend(spendRaw, out);
  const checksRaw = readOptionalFile(join(telemetryDir, 'checks.jsonl'));
  if (checksRaw !== null) ingestChecks(checksRaw, out);
  const truthRaw = readOptionalFile(join(telemetryDir, 'truth.json'));
  if (truthRaw !== null) ingestTruth(truthRaw, out);
  return out;
}

export function formatRatchetTable(
  registry: RatchetRegistry,
  measured: Readonly<Record<string, number>>,
  statuses: Readonly<Record<string, RatchetMetricStatus>> = {},
): string {
  const rows: string[][] = [['metric', 'category', 'baseline', 'best', 'live', '10x', '100x', 'unit', 'status']];
  for (const [id, e] of Object.entries(registry.benchmarks)) {
    const val = measured[id];
    const live = val === undefined ? '-' : String(val);
    const st = statuses[id] ?? (val === undefined ? 'skipped' : compareRatchet(e, val));
    rows.push([id, e.category, String(e.baseline), String(e.currentBest), live, String(e.target10x), String(e.target100x), e.unit, st]);
  }
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? [];
  return rows.map((r) => r.map((c, i) => (i < 2 || i >= 7 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join('  ').trimEnd()).join('\n');
}
