// SPDX-License-Identifier: MIT
// Canonical Competitor Killer Arena receipt contract (siso.arena-receipt/1) and p95 regression ratchet.
// Pure, zero runtime dependencies; fail-closed on unknown/sensitive fields, tampered sha256, or regressions.
import { err, ok, type Parsed } from '../../contract/index.ts';
import { findSecrets, isRecord, isoDay, sha256, unknownKeys } from '../../contract/contract.api.ts';
import { canonicalJson } from '../../contract/reliability.api.ts';

export const ARENA_RECEIPT_SCHEMA = 'siso.arena-receipt/1' as const;
export const DEFAULT_MAX_REGRESSION_FACTOR = 1.15;
export const PERMISSIVE_LICENCES = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC'] as const;

export type ArenaVerdict = 'beats' | 'ties' | 'loses' | 'invalid';
export type ArenaContenderKind = 'subject' | 'competitor';

export interface ArenaHostInfo {
  readonly platform: string;
  readonly arch: string;
  readonly node_version: string;
  readonly cpu_count: number;
}

export interface ArenaMetric {
  readonly latency_p50_ms: number;
  readonly latency_p95_ms: number;
  readonly latency_p99_ms: number;
  readonly pass_rate: number;
  readonly peak_rss_mib: number;
  readonly size_bytes: number;
  readonly samples?: number;
}

export interface ArenaContender {
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  readonly kind: ArenaContenderKind;
  readonly command?: readonly string[];
  readonly runner?: () => boolean | void | Promise<boolean | void>;
  readonly size_bytes?: number;
}

export interface ArenaContenderResult {
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  readonly kind: ArenaContenderKind;
  readonly command?: readonly string[];
  readonly metrics: ArenaMetric;
}

export interface ArenaSuite {
  readonly suite_id: string;
  readonly description: string;
  readonly warmup_rounds: number;
  readonly measured_rounds: number;
  readonly tie_band_pct?: number;
  readonly contenders: readonly ArenaContender[];
}

export interface ArenaReceipt {
  readonly schema: typeof ARENA_RECEIPT_SCHEMA;
  readonly suite_id: string;
  readonly ts: string;
  readonly host_info: ArenaHostInfo;
  readonly contenders: readonly ArenaContenderResult[];
  readonly winner: string | null;
  readonly ratio_vs_best_competitor: number | null;
  readonly verdict: ArenaVerdict;
  readonly sha256: string;
}

export interface RatchetComparison {
  readonly contender: string;
  readonly baseline_p95_ms: number;
  readonly current_p95_ms: number;
  readonly p95_ratio: number;
  readonly baseline_pass_rate: number;
  readonly current_pass_rate: number;
  readonly passed: boolean;
}

export interface RatchetFailure {
  readonly code:
    | 'invalid_receipt'
    | 'suite_mismatch'
    | 'invalid_factor'
    | 'invalid_verdict'
    | 'contender_missing'
    | 'pass_rate_dropped'
    | 'p95_regression'
    | 'verdict_regressed';
  readonly contender?: string;
  readonly message: string;
}

export interface RatchetResult {
  readonly ok: boolean;
  readonly suite_id: string;
  readonly max_regression_factor: number;
  readonly comparisons: readonly RatchetComparison[];
  readonly failures: readonly RatchetFailure[];
}

const RECEIPT_KEYS = [
  'schema', 'suite_id', 'ts', 'host_info', 'contenders',
  'winner', 'ratio_vs_best_competitor', 'verdict', 'sha256',
] as const;
const HOST_KEYS = ['platform', 'arch', 'node_version', 'cpu_count'] as const;
const CONTENDER_KEYS = ['name', 'version', 'licence', 'kind', 'command', 'metrics'] as const;
const METRIC_KEYS = [
  'latency_p50_ms', 'latency_p95_ms', 'latency_p99_ms',
  'pass_rate', 'peak_rss_mib', 'size_bytes', 'samples',
] as const;

const VERDICTS: ReadonlySet<string> = new Set<ArenaVerdict>(['beats', 'ties', 'loses', 'invalid']);
const CONTENDER_KINDS: ReadonlySet<string> = new Set<ArenaContenderKind>(['subject', 'competitor']);
const LICENCE_MAP: ReadonlyMap<string, string> = new Map([
  ['mit', 'MIT'],
  ['apache-2.0', 'Apache-2.0'],
  ['apache 2.0', 'Apache-2.0'],
  ['apache2', 'Apache-2.0'],
  ['bsd-2-clause', 'BSD-2-Clause'],
  ['bsd-3-clause', 'BSD-3-Clause'],
  ['bsd', 'BSD-3-Clause'],
  ['isc', 'ISC'],
]);

const BANNED_KEY_RE = new RegExp(
  '(?:prompt|secret|token|passw(?:or)?d|api[_-]?key|credential|email|phone|ssn|pii|transcript|hostname|username|cookie|auth|private[_-]?key)',
  'i',
);
const TS_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const HOME_PATH_RE = /(?:^|[\s"'(=])\/(?:Users|home)\/[^\s/"')]+/i;

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = TS_RE.exec(value);
  if (!m) return false;
  if (isoDay(m[1] ?? '') === null) return false;
  const hour = Number(m[2]), minute = Number(m[3]), second = Number(m[4]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function detectLeak(text: string): string | null {
  const hits = findSecrets(text);
  if (hits.length > 0) return `secret (${hits[0]?.id ?? 'secret'})`;
  if (EMAIL_RE.test(text)) return 'pii (email)';
  if (HOME_PATH_RE.test(text)) return 'pii (home-path)';
  return null;
}

function checkNoBannedKeys(obj: Record<string, unknown>, where: string): string | null {
  for (const key of Object.keys(obj)) {
    if (BANNED_KEY_RE.test(key)) return `${where}: forbidden sensitive/PII field "${key}"`;
  }
  return null;
}

/** True when `licence` matches the permissive MIT/Apache/BSD/ISC allowlist. */
export function isPermissiveLicence(licence: string): boolean {
  return LICENCE_MAP.has(licence.trim().toLowerCase());
}

/** Validate and normalize a contender's licence against the permissive allowlist (MIT/Apache/BSD/ISC). */
export function validateContenderLicence(licence: string): Parsed<string> {
  if (typeof licence !== 'string' || licence.trim().length === 0) {
    return err('arena: contender licence is required');
  }
  const normalized = LICENCE_MAP.get(licence.trim().toLowerCase());
  if (normalized === undefined) {
    return err(`arena: disallowed licence "${licence}" (allowed: ${PERMISSIVE_LICENCES.join(', ')})`);
  }
  return ok(normalized);
}

/** Deterministic SHA-256 digest of a canonical arena receipt payload (excluding the `sha256` field). */
export function computeArenaReceiptSha256(body: Omit<ArenaReceipt, 'sha256'>): string {
  return sha256(canonicalJson(body));
}

function parseHostInfo(raw: unknown): Parsed<ArenaHostInfo> {
  if (!isRecord(raw)) return err('arena-receipt: host_info must be an object');
  const banned = checkNoBannedKeys(raw, 'arena-receipt.host_info');
  if (banned !== null) return err(banned);
  const extra = unknownKeys(raw, HOST_KEYS);
  if (extra.length > 0) return err(`arena-receipt: unknown host_info field(s): ${extra.join(', ')}`);
  const platform = raw['platform'];
  const arch = raw['arch'];
  const nodeVersion = raw['node_version'];
  const cpuCount = raw['cpu_count'];
  if (typeof platform !== 'string' || !SLUG_RE.test(platform)) return err('arena-receipt: invalid host_info.platform');
  if (typeof arch !== 'string' || !SLUG_RE.test(arch)) return err('arena-receipt: invalid host_info.arch');
  if (typeof nodeVersion !== 'string' || !VERSION_RE.test(nodeVersion)) {
    return err('arena-receipt: invalid host_info.node_version');
  }
  if (!isNonNegInt(cpuCount) || cpuCount < 1 || cpuCount > 4096) {
    return err('arena-receipt: host_info.cpu_count must be a positive integer');
  }
  return ok({ platform, arch, node_version: nodeVersion, cpu_count: cpuCount });
}

function parseMetric(raw: unknown, label: string): Parsed<ArenaMetric> {
  if (!isRecord(raw)) return err(`arena-receipt: ${label}.metrics must be an object`);
  const banned = checkNoBannedKeys(raw, `arena-receipt.${label}.metrics`);
  if (banned !== null) return err(banned);
  const extra = unknownKeys(raw, METRIC_KEYS);
  if (extra.length > 0) return err(`arena-receipt: unknown ${label}.metrics field(s): ${extra.join(', ')}`);

  const p50 = raw['latency_p50_ms'];
  const p95 = raw['latency_p95_ms'];
  const p99 = raw['latency_p99_ms'];
  const passRate = raw['pass_rate'];
  const peakRss = raw['peak_rss_mib'];
  const sizeBytes = raw['size_bytes'];
  const samples = raw['samples'];

  if (!isFiniteNonNeg(p50) || !isFiniteNonNeg(p95) || !isFiniteNonNeg(p99)) {
    return err(`arena-receipt: ${label}.metrics latencies must be finite non-negative numbers`);
  }
  if (p50 > p95 || p95 > p99) {
    return err(`arena-receipt: ${label}.metrics must satisfy latency_p50_ms <= latency_p95_ms <= latency_p99_ms`);
  }
  if (!isFiniteNonNeg(passRate) || passRate > 1) {
    return err(`arena-receipt: ${label}.metrics.pass_rate must be in [0, 1]`);
  }
  if (!isFiniteNonNeg(peakRss)) {
    return err(`arena-receipt: ${label}.metrics.peak_rss_mib must be a finite non-negative number`);
  }
  if (!isNonNegInt(sizeBytes)) {
    return err(`arena-receipt: ${label}.metrics.size_bytes must be a non-negative safe integer`);
  }
  if (samples !== undefined && (!isNonNegInt(samples) || samples < 1)) {
    return err(`arena-receipt: ${label}.metrics.samples must be a positive integer`);
  }
  return ok({
    latency_p50_ms: p50,
    latency_p95_ms: p95,
    latency_p99_ms: p99,
    pass_rate: passRate,
    peak_rss_mib: peakRss,
    size_bytes: sizeBytes,
    ...(samples !== undefined ? { samples } : {}),
  });
}

function parseContenderResult(raw: unknown, index: number): Parsed<ArenaContenderResult> {
  const label = `contenders[${String(index)}]`;
  if (!isRecord(raw)) return err(`arena-receipt: ${label} must be an object`);
  const banned = checkNoBannedKeys(raw, `arena-receipt.${label}`);
  if (banned !== null) return err(banned);
  const extra = unknownKeys(raw, CONTENDER_KEYS);
  if (extra.length > 0) return err(`arena-receipt: unknown ${label} field(s): ${extra.join(', ')}`);

  const name = raw['name'];
  const version = raw['version'];
  const licence = raw['licence'];
  const kind = raw['kind'];
  const command = raw['command'];

  if (typeof name !== 'string' || !SLUG_RE.test(name)) return err(`arena-receipt: invalid ${label}.name`);
  if (typeof version !== 'string' || !VERSION_RE.test(version)) return err(`arena-receipt: invalid ${label}.version`);
  if (typeof licence !== 'string' || !isPermissiveLicence(licence)) {
    return err(`arena-receipt: ${label}.licence must be a permissive licence (${PERMISSIVE_LICENCES.join(', ')})`);
  }
  if (typeof kind !== 'string' || !CONTENDER_KINDS.has(kind)) {
    return err(`arena-receipt: ${label}.kind must be "subject" or "competitor"`);
  }
  let parsedCommand: readonly string[] | undefined;
  if (command !== undefined) {
    if (!Array.isArray(command) || command.length === 0 || !command.every((c) => typeof c === 'string' && c.length > 0)) {
      return err(`arena-receipt: ${label}.command must be a non-empty string array`);
    }
    parsedCommand = command as readonly string[];
  }
  const metrics = parseMetric(raw['metrics'], label);
  if (!metrics.ok) return metrics;
  return ok({
    name,
    version,
    licence,
    kind: kind as ArenaContenderKind,
    ...(parsedCommand !== undefined ? { command: parsedCommand } : {}),
    metrics: metrics.value,
  });
}

/** Strict fail-closed validation of an untrusted `siso.arena-receipt/1` object. */
export function validateArenaReceipt(value: unknown): Parsed<ArenaReceipt> {
  if (!isRecord(value)) return err('arena-receipt: expected JSON object');
  const banned = checkNoBannedKeys(value, 'arena-receipt');
  if (banned !== null) return err(banned);
  const extra = unknownKeys(value, RECEIPT_KEYS);
  if (extra.length > 0) return err(`arena-receipt: unknown field(s): ${extra.join(', ')}`);

  if (value['schema'] !== ARENA_RECEIPT_SCHEMA) {
    return err(`arena-receipt: expected schema "${ARENA_RECEIPT_SCHEMA}"`);
  }
  const suiteId = value['suite_id'];
  if (typeof suiteId !== 'string' || !SLUG_RE.test(suiteId)) {
    return err('arena-receipt: suite_id must be a valid non-empty slug');
  }
  const ts = value['ts'];
  if (!isUtcTimestamp(ts)) return err('arena-receipt: ts must be a valid UTC ISO-8601 timestamp');

  const hostInfo = parseHostInfo(value['host_info']);
  if (!hostInfo.ok) return hostInfo;

  const rawContenders = value['contenders'];
  if (!Array.isArray(rawContenders) || rawContenders.length === 0) {
    return err('arena-receipt: contenders must be a non-empty array');
  }
  const contenders: ArenaContenderResult[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < rawContenders.length; i++) {
    const parsed = parseContenderResult(rawContenders[i], i);
    if (!parsed.ok) return parsed;
    if (seenNames.has(parsed.value.name)) {
      return err(`arena-receipt: duplicate contender name "${parsed.value.name}"`);
    }
    seenNames.add(parsed.value.name);
    contenders.push(parsed.value);
  }

  const winner = value['winner'];
  if (winner !== null && (typeof winner !== 'string' || !seenNames.has(winner))) {
    return err('arena-receipt: winner must be null or match a contender name');
  }

  const ratio = value['ratio_vs_best_competitor'];
  if (ratio !== null && (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0)) {
    return err('arena-receipt: ratio_vs_best_competitor must be null or a finite positive number');
  }

  const verdict = value['verdict'];
  if (typeof verdict !== 'string' || !VERDICTS.has(verdict)) {
    return err('arena-receipt: verdict must be beats, ties, loses, or invalid');
  }

  const digest = value['sha256'];
  if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
    return err('arena-receipt: sha256 must be 64 lowercase hex characters');
  }

  const body: Omit<ArenaReceipt, 'sha256'> = {
    schema: ARENA_RECEIPT_SCHEMA,
    suite_id: suiteId,
    ts,
    host_info: hostInfo.value,
    contenders,
    winner,
    ratio_vs_best_competitor: ratio,
    verdict: verdict as ArenaVerdict,
  };
  const expectedSha = computeArenaReceiptSha256(body);
  if (digest !== expectedSha) {
    return err(`arena-receipt: sha256 mismatch (expected ${expectedSha}, got ${digest})`);
  }

  const receipt: ArenaReceipt = { ...body, sha256: digest };
  const leak = detectLeak(canonicalJson(receipt));
  if (leak !== null) return err(`arena-receipt: refused due to leaked ${leak}`);
  return ok(receipt);
}

/**
 * Fail-closed regression ratchet comparing `current` against `baseline`.
 * Hard-fails whenever any contender's p95 latency regresses beyond `baseline.p95 * maxRegressionFactor`
 * (default 1.15x) or its pass_rate drops, or either receipt is invalid.
 */
export function checkRatchet(
  current: ArenaReceipt,
  baseline: ArenaReceipt,
  maxRegressionFactor = DEFAULT_MAX_REGRESSION_FACTOR,
): RatchetResult {
  const failures: RatchetFailure[] = [];
  const comparisons: RatchetComparison[] = [];

  if (!Number.isFinite(maxRegressionFactor) || maxRegressionFactor <= 0) {
    return {
      ok: false,
      suite_id: current.suite_id,
      max_regression_factor: maxRegressionFactor,
      comparisons,
      failures: [{ code: 'invalid_factor', message: `maxRegressionFactor must be finite > 0 (got ${String(maxRegressionFactor)})` }],
    };
  }

  const validCurrent = validateArenaReceipt(current);
  if (!validCurrent.ok) {
    failures.push({ code: 'invalid_receipt', message: `current receipt invalid: ${validCurrent.error}` });
  }
  const validBaseline = validateArenaReceipt(baseline);
  if (!validBaseline.ok) {
    failures.push({ code: 'invalid_receipt', message: `baseline receipt invalid: ${validBaseline.error}` });
  }
  if (failures.length > 0) {
    return { ok: false, suite_id: current.suite_id, max_regression_factor: maxRegressionFactor, comparisons, failures };
  }

  if (current.suite_id !== baseline.suite_id) {
    return {
      ok: false,
      suite_id: current.suite_id,
      max_regression_factor: maxRegressionFactor,
      comparisons,
      failures: [{
        code: 'suite_mismatch',
        message: `suite_id mismatch: current="${current.suite_id}" vs baseline="${baseline.suite_id}"`,
      }],
    };
  }

  if (current.verdict === 'invalid') {
    failures.push({ code: 'invalid_verdict', message: 'current receipt has verdict "invalid"' });
  }
  if (baseline.verdict === 'beats' && current.verdict === 'loses') {
    failures.push({ code: 'verdict_regressed', message: 'verdict regressed from "beats" to "loses"' });
  }

  const currentByName = new Map(current.contenders.map((c) => [c.name, c]));
  for (const base of baseline.contenders) {
    const cur = currentByName.get(base.name);
    if (!cur) {
      failures.push({
        code: 'contender_missing',
        contender: base.name,
        message: `contender "${base.name}" missing from current receipt`,
      });
      continue;
    }

    const baseP95 = base.metrics.latency_p95_ms;
    const curP95 = cur.metrics.latency_p95_ms;
    const p95Ratio = baseP95 > 0 ? curP95 / baseP95 : (curP95 > 0 ? Number.POSITIVE_INFINITY : 1);
    let passed = true;

    if (cur.metrics.pass_rate < base.metrics.pass_rate) {
      passed = false;
      failures.push({
        code: 'pass_rate_dropped',
        contender: base.name,
        message: `${base.name}: pass_rate dropped from ${String(base.metrics.pass_rate)} to ${String(cur.metrics.pass_rate)}`,
      });
    }

    // Subject regressions always hard-fail the ratchet; competitor baselines are tracked without blocking subject wins.
    if (base.kind === 'subject' && curP95 > baseP95 * maxRegressionFactor) {
      passed = false;
      failures.push({
        code: 'p95_regression',
        contender: base.name,
        message: `${base.name}: p95 regressed from ${baseP95.toFixed(4)}ms to ${curP95.toFixed(4)}ms`
          + ` (${p95Ratio.toFixed(3)}x > ${String(maxRegressionFactor)}x limit)`,
      });
    }

    comparisons.push({
      contender: base.name,
      baseline_p95_ms: baseP95,
      current_p95_ms: curP95,
      p95_ratio: Number.isFinite(p95Ratio) ? Math.round(p95Ratio * 10_000) / 10_000 : 0,
      baseline_pass_rate: base.metrics.pass_rate,
      current_pass_rate: cur.metrics.pass_rate,
      passed,
    });
  }

  return {
    ok: failures.length === 0,
    suite_id: current.suite_id,
    max_regression_factor: maxRegressionFactor,
    comparisons,
    failures,
  };
}
