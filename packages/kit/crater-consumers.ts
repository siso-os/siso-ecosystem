// SPDX-License-Identifier: MIT
// External-consumer compatibility runner for Bedrock Crater (`siso.crater-manifest/1` & `siso.crater-receipt/1`).
// Runs downstream consumer checks against BOTH `base` and `candidate` revisions inside isolated
// disposable checkouts with zero ambient secrets, bounded per-consumer timeouts, optional
// built-in archetype checks, and fail-closed deterministic hashed/signed JSON receipts.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { err, ok, type Parsed } from '../contract/index.ts';
import { findSecrets, isRecord, parseJson, redact, sha256, unknownKeys } from '../contract/contract.api.ts';
import { canonicalJson } from '../contract/reliability.api.ts';

export const CRATER_MANIFEST_SCHEMA = 'siso.crater-manifest/1' as const;
export const CRATER_RECEIPT_SCHEMA = 'siso.crater-receipt/1' as const;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

const CONSUMER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_CONSUMERS = 500;
const MAX_ENV_VARS = 64;
const MAX_CAPTURE_BYTES = 1024 * 1024;
const MAX_EXCERPT_CHARS = 4096;
const GIT_OP_TIMEOUT_MS = 60_000;
const SKIP_COPY_NAMES: ReadonlySet<string> = new Set(['.git', '.out', 'scratch']);
const GIT_URL_RE = /^(?:https?:\/\/|ssh:\/\/|git@|file:\/\/)/;

const RESERVED_ENV_KEYS: ReadonlySet<string> = new Set([
  'TZ',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'PATH',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
]);

/** Raised on invalid manifest, options, or base/candidate paths (maps to CLI exit 2). */
export class CraterInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CraterInputError';
  }
}

export interface CraterConsumer {
  readonly id: string;
  readonly repo: string;
  readonly ref?: string;
  readonly targetLinkPath?: string;
  readonly checkCmd: string | readonly string[];
  readonly timeoutMs: number;
  readonly required: boolean;
  readonly isolatedEnv: Readonly<Record<string, string>>;
}

export interface CraterManifest {
  readonly schema: typeof CRATER_MANIFEST_SCHEMA;
  readonly name?: string;
  readonly consumers: readonly CraterConsumer[];
}

export type CraterSideStatus = 'PASS' | 'FAIL' | 'TIMEOUT' | 'SETUP_ERROR' | 'SKIPPED';

export interface CraterSideResult {
  readonly status: CraterSideStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly outputExcerpt: string;
  readonly error?: string;
}

export type CraterOutcome =
  | 'PASS'
  | 'REGRESSION'
  | 'PRE_EXISTING_FAIL'
  | 'FIXED'
  | 'TIMEOUT'
  | 'SETUP_ERROR';

export type CraterBlockingReason = 'REGRESSION' | 'INCONCLUSIVE_BLOCK';
export type CraterVerdict = 'ALLOW' | 'BLOCK';

export interface CraterClassification {
  readonly outcome: CraterOutcome;
  readonly blocking: boolean;
  readonly blockReason: CraterBlockingReason | null;
  readonly note: string;
}

export interface CraterConsumerResult {
  readonly id: string;
  readonly repo: string;
  readonly required: boolean;
  readonly outcome: CraterOutcome;
  readonly blocking: boolean;
  readonly blockReason: CraterBlockingReason | null;
  readonly durationMs: number;
  readonly base: CraterSideResult;
  readonly candidate: CraterSideResult;
  readonly note: string;
}

export interface CraterArchetypeCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface CraterArchetypesSummary {
  readonly ok: boolean;
  readonly checks: readonly CraterArchetypeCheck[];
}

export interface CraterSummary {
  readonly total: number;
  readonly executed: number;
  readonly skippedByFailFast: number;
  readonly passed: number;
  readonly regressions: number;
  readonly preExistingFails: number;
  readonly fixed: number;
  readonly timeouts: number;
  readonly setupErrors: number;
  readonly inconclusiveBlocks: number;
  readonly archetypeFailures: number;
  readonly blockingConsumers: readonly string[];
  readonly regressionConsumers: readonly string[];
  readonly preExistingFailConsumers: readonly string[];
}

export interface CraterReceiptBody {
  readonly schema: typeof CRATER_RECEIPT_SCHEMA;
  readonly manifestName?: string;
  readonly verdict: CraterVerdict;
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly failFast: boolean;
  readonly archetypes?: CraterArchetypesSummary;
  readonly summary: CraterSummary;
  readonly consumers: readonly CraterConsumerResult[];
}

export interface CraterReceipt extends CraterReceiptBody {
  readonly sha256: string;
  readonly signature?: string;
}

export interface RunConsumerCraterOptions {
  readonly baseDir: string;
  readonly candidateDir: string;
  readonly manifestDir?: string;
  readonly baseSha?: string;
  readonly candidateSha?: string;
  readonly failFast?: boolean;
  readonly strictBaseline?: boolean;
  readonly signingKey?: string;
  readonly archetypeRunner?: () => CraterArchetypesSummary;
  readonly onConsumerDone?: (result: CraterConsumerResult) => void;
}

export interface LoadedManifest {
  readonly manifest: CraterManifest;
  readonly manifestDir: string;
}

const MANIFEST_KEYS = ['schema', 'name', 'consumers'] as const;
const CONSUMER_KEYS = [
  'id',
  'repo',
  'ref',
  'targetLinkPath',
  'checkCmd',
  'timeoutMs',
  'required',
  'isolatedEnv',
] as const;
const RECEIPT_KEYS = [
  'schema',
  'manifestName',
  'verdict',
  'baseSha',
  'candidateSha',
  'failFast',
  'archetypes',
  'summary',
  'consumers',
  'sha256',
  'signature',
] as const;
const ARCHETYPES_KEYS = ['ok', 'checks'] as const;
const ARCHETYPE_CHECK_KEYS = ['id', 'ok', 'detail'] as const;
const SUMMARY_KEYS = [
  'total',
  'executed',
  'skippedByFailFast',
  'passed',
  'regressions',
  'preExistingFails',
  'fixed',
  'timeouts',
  'setupErrors',
  'inconclusiveBlocks',
  'archetypeFailures',
  'blockingConsumers',
  'regressionConsumers',
  'preExistingFailConsumers',
] as const;
const CONSUMER_RESULT_KEYS = [
  'id',
  'repo',
  'required',
  'outcome',
  'blocking',
  'blockReason',
  'durationMs',
  'base',
  'candidate',
  'note',
] as const;
const SIDE_RESULT_KEYS = [
  'status',
  'exitCode',
  'signal',
  'durationMs',
  'timedOut',
  'outputExcerpt',
  'error',
] as const;

const SIDE_STATUSES: ReadonlySet<string> = new Set<CraterSideStatus>([
  'PASS',
  'FAIL',
  'TIMEOUT',
  'SETUP_ERROR',
  'SKIPPED',
]);
const OUTCOMES: ReadonlySet<string> = new Set<CraterOutcome>([
  'PASS',
  'REGRESSION',
  'PRE_EXISTING_FAIL',
  'FIXED',
  'TIMEOUT',
  'SETUP_ERROR',
]);
const BLOCK_REASONS: ReadonlySet<string> = new Set<CraterBlockingReason>([
  'REGRESSION',
  'INCONCLUSIVE_BLOCK',
]);
const VERDICTS: ReadonlySet<string> = new Set<CraterVerdict>(['ALLOW', 'BLOCK']);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseNonEmptyPlainString(value: unknown, field: string): Parsed<string> {
  if (typeof value !== 'string') return err(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return err(`${field} must be non-empty`);
  if (hasControlChars(trimmed)) return err(`${field} must not contain control characters`);
  return ok(trimmed);
}

function parseSafeRelativePath(value: unknown, field: string): Parsed<string> {
  const str = parseNonEmptyPlainString(value, field);
  if (!str.ok) return str;
  const normalized = str.value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return err(`${field} must be a relative path inside the consumer checkout`);
  }
  const parts = normalized.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    return err(`${field} must not contain empty, ".", or ".." path segments`);
  }
  return ok(normalized);
}

function parseCheckCmd(value: unknown, field: string): Parsed<string | readonly string[]> {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return err(`${field} must be a non-empty command string`);
    if (trimmed.includes('\0')) return err(`${field} must not contain NUL bytes`);
    return ok(trimmed);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return err(`${field} array must have at least one element`);
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      if (typeof item !== 'string' || item.includes('\0')) {
        return err(`${field}[${String(i)}] must be a string without NUL bytes`);
      }
      if (i === 0 && item.trim().length === 0) {
        return err(`${field}[0] executable must be non-empty`);
      }
      parts.push(item);
    }
    return ok(parts);
  }
  return err(`${field} must be a command string or string array`);
}

function parseIsolatedEnv(value: unknown, field: string): Parsed<Readonly<Record<string, string>>> {
  if (value === undefined) return ok({});
  if (!isRecord(value)) return err(`${field} must be an object mapping env var names to strings`);
  const keys = Object.keys(value);
  if (keys.length > MAX_ENV_VARS) {
    return err(`${field} may declare at most ${String(MAX_ENV_VARS)} variables`);
  }
  const out: Record<string, string> = {};
  for (const key of keys.toSorted()) {
    if (!ENV_KEY_RE.test(key)) {
      return err(`${field}.${key}: invalid environment variable name`);
    }
    if (RESERVED_ENV_KEYS.has(key) || key.startsWith('CRATER_') || key.startsWith('GIT_')) {
      return err(`${field}.${key}: cannot override reserved isolation variable`);
    }
    const rawVal = value[key];
    if (typeof rawVal !== 'string') {
      return err(`${field}.${key}: value must be a string`);
    }
    if (rawVal.includes('\0')) {
      return err(`${field}.${key}: value must not contain NUL bytes`);
    }
    if (findSecrets(`${key}=${rawVal}`).length > 0) {
      return err(`${field}.${key}: refused secret-like value in manifest isolatedEnv`);
    }
    out[key] = rawVal;
  }
  return ok(out);
}

function parseConsumer(raw: unknown, index: number): Parsed<CraterConsumer> {
  const prefix = `crater-manifest: consumers[${String(index)}]`;
  if (!isRecord(raw)) return err(`${prefix} must be an object`);
  const extra = unknownKeys(raw, CONSUMER_KEYS);
  if (extra.length > 0) return err(`${prefix}: unknown keys (${extra.join(', ')})`);

  const idRes = parseNonEmptyPlainString(raw['id'], `${prefix}.id`);
  if (!idRes.ok) return idRes;
  if (!CONSUMER_ID_RE.test(idRes.value)) {
    return err(`${prefix}.id: must match ${CONSUMER_ID_RE.source}`);
  }

  const repoRes = parseNonEmptyPlainString(raw['repo'], `${prefix}.repo`);
  if (!repoRes.ok) return repoRes;

  let ref: string | undefined;
  if (raw['ref'] !== undefined) {
    const refRes = parseNonEmptyPlainString(raw['ref'], `${prefix}.ref`);
    if (!refRes.ok) return refRes;
    if (refRes.value.startsWith('-') || refRes.value.includes('..')) {
      return err(`${prefix}.ref: invalid git ref "${refRes.value}"`);
    }
    ref = refRes.value;
  }

  let targetLinkPath: string | undefined;
  if (raw['targetLinkPath'] !== undefined) {
    const linkRes = parseSafeRelativePath(raw['targetLinkPath'], `${prefix}.targetLinkPath`);
    if (!linkRes.ok) return linkRes;
    targetLinkPath = linkRes.value;
  }

  const cmdRes = parseCheckCmd(raw['checkCmd'], `${prefix}.checkCmd`);
  if (!cmdRes.ok) return cmdRes;

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (raw['timeoutMs'] !== undefined) {
    const t = raw['timeoutMs'];
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 1 || t > MAX_TIMEOUT_MS) {
      return err(`${prefix}.timeoutMs must be an integer between 1 and ${String(MAX_TIMEOUT_MS)}`);
    }
    timeoutMs = t;
  }

  if (typeof raw['required'] !== 'boolean') {
    return err(`${prefix}.required must be a boolean`);
  }

  const envRes = parseIsolatedEnv(raw['isolatedEnv'], `${prefix}.isolatedEnv`);
  if (!envRes.ok) return envRes;

  return ok({
    id: idRes.value,
    repo: repoRes.value,
    ...(ref !== undefined ? { ref } : {}),
    ...(targetLinkPath !== undefined ? { targetLinkPath } : {}),
    checkCmd: cmdRes.value,
    timeoutMs,
    required: raw['required'],
    isolatedEnv: envRes.value,
  });
}

/** Validate an untrusted value against `siso.crater-manifest/1`. Fail-closed on unknown keys or invalid entries. */
export function parseCraterManifest(raw: unknown): Parsed<CraterManifest> {
  if (!isRecord(raw)) return err('crater-manifest: root must be a JSON object');
  const extra = unknownKeys(raw, MANIFEST_KEYS);
  if (extra.length > 0) return err(`crater-manifest: unknown keys (${extra.join(', ')})`);

  if (raw['schema'] !== CRATER_MANIFEST_SCHEMA) {
    return err(`crater-manifest: schema must be "${CRATER_MANIFEST_SCHEMA}"`);
  }

  let name: string | undefined;
  if (raw['name'] !== undefined) {
    const nameRes = parseNonEmptyPlainString(raw['name'], 'crater-manifest: name');
    if (!nameRes.ok) return nameRes;
    name = nameRes.value;
  }

  const rawConsumers = raw['consumers'];
  if (!Array.isArray(rawConsumers) || rawConsumers.length === 0) {
    return err('crater-manifest: consumers must be a non-empty array');
  }
  if (rawConsumers.length > MAX_CONSUMERS) {
    return err(`crater-manifest: consumers exceeds cap of ${String(MAX_CONSUMERS)}`);
  }

  const consumers: CraterConsumer[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawConsumers.length; i++) {
    const parsed = parseConsumer(rawConsumers[i], i);
    if (!parsed.ok) return parsed;
    if (seen.has(parsed.value.id)) {
      return err(`crater-manifest: duplicate consumer id "${parsed.value.id}"`);
    }
    seen.add(parsed.value.id);
    consumers.push(parsed.value);
  }

  return ok({
    schema: CRATER_MANIFEST_SCHEMA,
    ...(name !== undefined ? { name } : {}),
    consumers,
  });
}

/** Read and validate a `siso.crater-manifest/1` file from disk. Throws `CraterInputError` on invalid input. */
export function loadCraterManifest(manifestPath: string): LoadedManifest {
  const absPath = resolve(manifestPath);
  let text: string;
  try {
    text = readFileSync(absPath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CraterInputError(`cannot read manifest "${manifestPath}": ${detail}`);
  }
  let parsedJson: unknown;
  try {
    parsedJson = parseJson(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CraterInputError(`manifest "${manifestPath}" is not valid JSON: ${detail}`);
  }
  const validated = parseCraterManifest(parsedJson);
  if (!validated.ok) {
    throw new CraterInputError(validated.error);
  }
  return { manifest: validated.value, manifestDir: dirname(absPath) };
}

/**
 * Strictly classify a consumer's base vs. candidate execution pair:
 * - `PASS`: base passed, candidate passed
 * - `REGRESSION`: base passed, candidate failed -> BLOCK release (when `required: true`)
 * - `PRE_EXISTING_FAIL`: base failed, candidate failed -> warn/inconclusive, NEVER false-pass
 * - `FIXED`: base failed, candidate passed
 * - `TIMEOUT` / `SETUP_ERROR`: fail-closed `INCONCLUSIVE_BLOCK` when `required: true`
 */
export function classifyConsumer(
  base: CraterSideResult,
  candidate: CraterSideResult,
  required: boolean,
  strictBaseline = false,
): CraterClassification {
  if (base.status === 'SETUP_ERROR' || candidate.status === 'SETUP_ERROR') {
    const side = base.status === 'SETUP_ERROR' ? 'base' : 'candidate';
    const detail = (side === 'base' ? base.error : candidate.error) ?? 'setup failed';
    return {
      outcome: 'SETUP_ERROR',
      blocking: required,
      blockReason: required ? 'INCONCLUSIVE_BLOCK' : null,
      note: required
        ? `Setup error on ${side} (${detail}); fail-closed INCONCLUSIVE_BLOCK.`
        : `Setup error on ${side} (${detail}); optional consumer did not block.`,
    };
  }

  if (base.status === 'TIMEOUT' || candidate.status === 'TIMEOUT') {
    const side = base.status === 'TIMEOUT' ? 'base' : 'candidate';
    return {
      outcome: 'TIMEOUT',
      blocking: required,
      blockReason: required ? 'INCONCLUSIVE_BLOCK' : null,
      note: required
        ? `Timed out on ${side}; fail-closed INCONCLUSIVE_BLOCK.`
        : `Timed out on ${side}; optional consumer did not block.`,
    };
  }

  if (base.status === 'PASS' && candidate.status === 'PASS') {
    return {
      outcome: 'PASS',
      blocking: false,
      blockReason: null,
      note: 'Both base and candidate passed.',
    };
  }

  if (base.status === 'PASS' && candidate.status === 'FAIL') {
    return {
      outcome: 'REGRESSION',
      blocking: required,
      blockReason: required ? 'REGRESSION' : null,
      note: required
        ? `Regression: base passed (exit ${String(base.exitCode ?? 0)}) but candidate failed (exit ${String(candidate.exitCode ?? 'signal')}).`
        : `Advisory regression on optional consumer (candidate exit ${String(candidate.exitCode ?? 'signal')}).`,
    };
  }

  if (base.status === 'FAIL' && candidate.status === 'PASS') {
    return {
      outcome: 'FIXED',
      blocking: false,
      blockReason: null,
      note: 'Base failed and candidate passed (consumer compatibility fixed).',
    };
  }

  if (base.status === 'FAIL' && candidate.status === 'FAIL') {
    const block = required && strictBaseline;
    return {
      outcome: 'PRE_EXISTING_FAIL',
      blocking: block,
      blockReason: block ? 'INCONCLUSIVE_BLOCK' : null,
      note: block
        ? 'Pre-existing baseline failure: both base and candidate failed; blocked by strictBaseline.'
        : 'Warning: pre-existing baseline failure (both base and candidate failed); not marked green.',
    };
  }

  return {
    outcome: 'SETUP_ERROR',
    blocking: required,
    blockReason: required ? 'INCONCLUSIVE_BLOCK' : null,
    note: `Incomplete execution (${base.status}/${candidate.status}); fail-closed.`,
  };
}

/** Aggregate per-consumer outcomes and optional built-in archetypes into a deterministic summary. */
function summarizeResults(
  results: readonly CraterConsumerResult[],
  totalConsumers: number,
  archetypes?: CraterArchetypesSummary,
): CraterSummary {
  let passed = 0;
  let regressions = 0;
  let preExistingFails = 0;
  let fixed = 0;
  let timeouts = 0;
  let setupErrors = 0;
  let inconclusiveBlocks = 0;
  const blockingConsumers: string[] = [];
  const regressionConsumers: string[] = [];
  const preExistingFailConsumers: string[] = [];

  for (const r of results) {
    switch (r.outcome) {
      case 'PASS':
        passed += 1;
        break;
      case 'REGRESSION':
        regressions += 1;
        regressionConsumers.push(r.id);
        break;
      case 'PRE_EXISTING_FAIL':
        preExistingFails += 1;
        preExistingFailConsumers.push(r.id);
        break;
      case 'FIXED':
        fixed += 1;
        break;
      case 'TIMEOUT':
        timeouts += 1;
        break;
      case 'SETUP_ERROR':
        setupErrors += 1;
        break;
      default: {
        const exhaustive: never = r.outcome;
        throw new Error(`unexpected outcome: ${String(exhaustive)}`);
      }
    }
    if (r.blocking) {
      blockingConsumers.push(r.id);
      if (r.blockReason === 'INCONCLUSIVE_BLOCK') {
        inconclusiveBlocks += 1;
      }
    }
  }

  const archetypeFailures = archetypes === undefined ? 0 : archetypes.checks.filter((c) => !c.ok).length;

  return {
    total: totalConsumers,
    executed: results.length,
    skippedByFailFast: Math.max(0, totalConsumers - results.length),
    passed,
    regressions,
    preExistingFails,
    fixed,
    timeouts,
    setupErrors,
    inconclusiveBlocks,
    archetypeFailures,
    blockingConsumers,
    regressionConsumers,
    preExistingFailConsumers,
  };
}

/** Deterministic SHA-256 hex digest over canonical JSON of the receipt body. */
function computeReceiptSha256(body: CraterReceiptBody): string {
  return sha256(canonicalJson(body));
}

/** Deterministic HMAC-SHA256 hex signature over canonical JSON of the receipt body. */
function signReceiptBody(body: CraterReceiptBody, signingKey: string): string {
  return createHmac('sha256', signingKey).update(canonicalJson(body)).digest('hex');
}

function parseNonNegInt(value: unknown, field: string): Parsed<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return err(`${field} must be a non-negative integer`);
  }
  return ok(value);
}

function parseStringArray(value: unknown, field: string): Parsed<readonly string[]> {
  if (!Array.isArray(value)) return err(`${field} must be an array of strings`);
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (typeof item !== 'string' || item.length === 0) {
      return err(`${field}[${String(i)}] must be a non-empty string`);
    }
    out.push(item);
  }
  return ok(out);
}

function parseArchetypes(raw: unknown): Parsed<CraterArchetypesSummary> {
  if (!isRecord(raw)) return err('crater-receipt: archetypes must be an object');
  const extra = unknownKeys(raw, ARCHETYPES_KEYS);
  if (extra.length > 0) return err(`crater-receipt: archetypes has unknown keys (${extra.join(', ')})`);
  if (typeof raw['ok'] !== 'boolean') return err('crater-receipt: archetypes.ok must be a boolean');
  if (!Array.isArray(raw['checks'])) return err('crater-receipt: archetypes.checks must be an array');

  const checks: CraterArchetypeCheck[] = [];
  for (let i = 0; i < raw['checks'].length; i++) {
    const item: unknown = raw['checks'][i];
    const p = `crater-receipt: archetypes.checks[${String(i)}]`;
    if (!isRecord(item)) return err(`${p} must be an object`);
    const itemExtra = unknownKeys(item, ARCHETYPE_CHECK_KEYS);
    if (itemExtra.length > 0) return err(`${p}: unknown keys (${itemExtra.join(', ')})`);
    const id = parseNonEmptyPlainString(item['id'], `${p}.id`);
    if (!id.ok) return id;
    if (typeof item['ok'] !== 'boolean') return err(`${p}.ok must be a boolean`);
    if (typeof item['detail'] !== 'string') return err(`${p}.detail must be a string`);
    checks.push({ id: id.value, ok: item['ok'], detail: item['detail'] });
  }
  const expectedOk = checks.every((c) => c.ok);
  if (raw['ok'] !== expectedOk) {
    return err('crater-receipt: archetypes.ok contradicts individual archetype checks');
  }
  return ok({ ok: raw['ok'], checks });
}

function parseSideResult(raw: unknown, field: string): Parsed<CraterSideResult> {
  if (!isRecord(raw)) return err(`${field} must be an object`);
  const extra = unknownKeys(raw, SIDE_RESULT_KEYS);
  if (extra.length > 0) return err(`${field}: unknown keys (${extra.join(', ')})`);

  const status = raw['status'];
  if (typeof status !== 'string' || !SIDE_STATUSES.has(status)) {
    return err(`${field}.status invalid`);
  }
  const exitCode = raw['exitCode'];
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) {
    return err(`${field}.exitCode must be an integer or null`);
  }
  const signal = raw['signal'];
  if (signal !== null && typeof signal !== 'string') {
    return err(`${field}.signal must be a string or null`);
  }
  const durationMs = parseNonNegInt(raw['durationMs'], `${field}.durationMs`);
  if (!durationMs.ok) return durationMs;
  if (typeof raw['timedOut'] !== 'boolean') return err(`${field}.timedOut must be a boolean`);
  if (typeof raw['outputExcerpt'] !== 'string') return err(`${field}.outputExcerpt must be a string`);
  const errorVal = raw['error'];
  if (errorVal !== undefined && typeof errorVal !== 'string') {
    return err(`${field}.error must be a string when present`);
  }
  return ok({
    status: status as CraterSideStatus,
    exitCode,
    signal,
    durationMs: durationMs.value,
    timedOut: raw['timedOut'],
    outputExcerpt: raw['outputExcerpt'],
    ...(errorVal !== undefined ? { error: errorVal } : {}),
  });
}

function parseConsumerResult(raw: unknown, index: number): Parsed<CraterConsumerResult> {
  const field = `crater-receipt: consumers[${String(index)}]`;
  if (!isRecord(raw)) return err(`${field} must be an object`);
  const extra = unknownKeys(raw, CONSUMER_RESULT_KEYS);
  if (extra.length > 0) return err(`${field}: unknown keys (${extra.join(', ')})`);

  const id = parseNonEmptyPlainString(raw['id'], `${field}.id`);
  if (!id.ok) return id;
  const repo = parseNonEmptyPlainString(raw['repo'], `${field}.repo`);
  if (!repo.ok) return repo;
  if (typeof raw['required'] !== 'boolean') return err(`${field}.required must be a boolean`);
  const outcome = raw['outcome'];
  if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) return err(`${field}.outcome invalid`);
  if (typeof raw['blocking'] !== 'boolean') return err(`${field}.blocking must be a boolean`);
  const blockReason = raw['blockReason'];
  if (blockReason !== null && (typeof blockReason !== 'string' || !BLOCK_REASONS.has(blockReason))) {
    return err(`${field}.blockReason invalid`);
  }
  if (raw['blocking'] && blockReason === null) {
    return err(`${field}: blocking consumer must declare blockReason`);
  }
  if (!raw['blocking'] && blockReason !== null) {
    return err(`${field}: non-blocking consumer must have null blockReason`);
  }
  const durationMs = parseNonNegInt(raw['durationMs'], `${field}.durationMs`);
  if (!durationMs.ok) return durationMs;
  const base = parseSideResult(raw['base'], `${field}.base`);
  if (!base.ok) return base;
  const candidate = parseSideResult(raw['candidate'], `${field}.candidate`);
  if (!candidate.ok) return candidate;
  if (typeof raw['note'] !== 'string') return err(`${field}.note must be a string`);

  return ok({
    id: id.value,
    repo: repo.value,
    required: raw['required'],
    outcome: outcome as CraterOutcome,
    blocking: raw['blocking'],
    blockReason: blockReason as CraterBlockingReason | null,
    durationMs: durationMs.value,
    base: base.value,
    candidate: candidate.value,
    note: raw['note'],
  });
}

function parseSummary(raw: unknown): Parsed<CraterSummary> {
  if (!isRecord(raw)) return err('crater-receipt: summary must be an object');
  const extra = unknownKeys(raw, SUMMARY_KEYS);
  if (extra.length > 0) return err(`crater-receipt: summary has unknown keys (${extra.join(', ')})`);

  const total = parseNonNegInt(raw['total'], 'summary.total');
  if (!total.ok) return total;
  const executed = parseNonNegInt(raw['executed'], 'summary.executed');
  if (!executed.ok) return executed;
  const skippedByFailFast = parseNonNegInt(raw['skippedByFailFast'], 'summary.skippedByFailFast');
  if (!skippedByFailFast.ok) return skippedByFailFast;
  const passed = parseNonNegInt(raw['passed'], 'summary.passed');
  if (!passed.ok) return passed;
  const regressions = parseNonNegInt(raw['regressions'], 'summary.regressions');
  if (!regressions.ok) return regressions;
  const preExistingFails = parseNonNegInt(raw['preExistingFails'], 'summary.preExistingFails');
  if (!preExistingFails.ok) return preExistingFails;
  const fixed = parseNonNegInt(raw['fixed'], 'summary.fixed');
  if (!fixed.ok) return fixed;
  const timeouts = parseNonNegInt(raw['timeouts'], 'summary.timeouts');
  if (!timeouts.ok) return timeouts;
  const setupErrors = parseNonNegInt(raw['setupErrors'], 'summary.setupErrors');
  if (!setupErrors.ok) return setupErrors;
  const inconclusiveBlocks = parseNonNegInt(raw['inconclusiveBlocks'], 'summary.inconclusiveBlocks');
  if (!inconclusiveBlocks.ok) return inconclusiveBlocks;
  const archetypeFailures = parseNonNegInt(raw['archetypeFailures'], 'summary.archetypeFailures');
  if (!archetypeFailures.ok) return archetypeFailures;
  const blockingConsumers = parseStringArray(raw['blockingConsumers'], 'summary.blockingConsumers');
  if (!blockingConsumers.ok) return blockingConsumers;
  const regressionConsumers = parseStringArray(raw['regressionConsumers'], 'summary.regressionConsumers');
  if (!regressionConsumers.ok) return regressionConsumers;
  const preExistingFailConsumers = parseStringArray(raw['preExistingFailConsumers'], 'summary.preExistingFailConsumers');
  if (!preExistingFailConsumers.ok) return preExistingFailConsumers;

  return ok({
    total: total.value,
    executed: executed.value,
    skippedByFailFast: skippedByFailFast.value,
    passed: passed.value,
    regressions: regressions.value,
    preExistingFails: preExistingFails.value,
    fixed: fixed.value,
    timeouts: timeouts.value,
    setupErrors: setupErrors.value,
    inconclusiveBlocks: inconclusiveBlocks.value,
    archetypeFailures: archetypeFailures.value,
    blockingConsumers: blockingConsumers.value,
    regressionConsumers: regressionConsumers.value,
    preExistingFailConsumers: preExistingFailConsumers.value,
  });
}

/** Verify structure, verdict consistency, SHA-256 content hash, and optional HMAC-SHA256 signature of a receipt. */
export function verifyCraterReceipt(raw: unknown, signingKey?: string): Parsed<CraterReceipt> {
  if (!isRecord(raw)) return err('crater-receipt: root must be a JSON object');
  const extra = unknownKeys(raw, RECEIPT_KEYS);
  if (extra.length > 0) return err(`crater-receipt: unknown keys (${extra.join(', ')})`);

  if (raw['schema'] !== CRATER_RECEIPT_SCHEMA) {
    return err(`crater-receipt: schema must be "${CRATER_RECEIPT_SCHEMA}"`);
  }

  let manifestName: string | undefined;
  if (raw['manifestName'] !== undefined) {
    const mn = parseNonEmptyPlainString(raw['manifestName'], 'crater-receipt: manifestName');
    if (!mn.ok) return mn;
    manifestName = mn.value;
  }

  const verdict = raw['verdict'];
  if (typeof verdict !== 'string' || !VERDICTS.has(verdict)) {
    return err('crater-receipt: verdict must be "ALLOW" or "BLOCK"');
  }

  const baseSha = parseNonEmptyPlainString(raw['baseSha'], 'crater-receipt: baseSha');
  if (!baseSha.ok) return baseSha;
  const candidateSha = parseNonEmptyPlainString(raw['candidateSha'], 'crater-receipt: candidateSha');
  if (!candidateSha.ok) return candidateSha;
  if (typeof raw['failFast'] !== 'boolean') return err('crater-receipt: failFast must be a boolean');

  let archetypes: CraterArchetypesSummary | undefined;
  if (raw['archetypes'] !== undefined) {
    const archRes = parseArchetypes(raw['archetypes']);
    if (!archRes.ok) return archRes;
    archetypes = archRes.value;
  }

  const summary = parseSummary(raw['summary']);
  if (!summary.ok) return summary;

  const rawConsumers = raw['consumers'];
  if (!Array.isArray(rawConsumers)) return err('crater-receipt: consumers must be an array');
  const consumers: CraterConsumerResult[] = [];
  for (let i = 0; i < rawConsumers.length; i++) {
    const parsed = parseConsumerResult(rawConsumers[i], i);
    if (!parsed.ok) return parsed;
    consumers.push(parsed.value);
  }

  const expectedSummary = summarizeResults(consumers, summary.value.total, archetypes);
  if (canonicalJson(expectedSummary) !== canonicalJson(summary.value)) {
    return err('crater-receipt: summary does not match consumer and archetype results');
  }

  const hasBlock =
    expectedSummary.blockingConsumers.length > 0 ||
    expectedSummary.archetypeFailures > 0 ||
    (archetypes !== undefined && !archetypes.ok);
  const expectedVerdict: CraterVerdict = hasBlock ? 'BLOCK' : 'ALLOW';
  if (verdict !== expectedVerdict) {
    return err(`crater-receipt: verdict "${verdict}" contradicts computed verdict "${expectedVerdict}"`);
  }

  const digest = raw['sha256'];
  if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
    return err('crater-receipt: sha256 must be 64 lowercase hex characters');
  }

  const body: CraterReceiptBody = {
    schema: CRATER_RECEIPT_SCHEMA,
    ...(manifestName !== undefined ? { manifestName } : {}),
    verdict: verdict as CraterVerdict,
    baseSha: baseSha.value,
    candidateSha: candidateSha.value,
    failFast: raw['failFast'],
    ...(archetypes !== undefined ? { archetypes } : {}),
    summary: summary.value,
    consumers,
  };

  const expectedSha = computeReceiptSha256(body);
  if (digest !== expectedSha) {
    return err(`crater-receipt: sha256 mismatch (expected ${expectedSha}, got ${digest})`);
  }

  const signature = raw['signature'];
  if (signature !== undefined && (typeof signature !== 'string' || !SHA256_RE.test(signature))) {
    return err('crater-receipt: signature must be 64 lowercase hex characters when present');
  }

  if (signingKey !== undefined) {
    if (signature === undefined) {
      return err('crater-receipt: missing signature required by signingKey');
    }
    const expectedSig = signReceiptBody(body, signingKey);
    const actualBuf = Buffer.from(signature, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return err('crater-receipt: invalid HMAC-SHA256 signature');
    }
  }

  return ok({
    ...body,
    sha256: digest,
    ...(signature !== undefined ? { signature } : {}),
  });
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function minimalGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    TZ: 'UTC',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function runGit(
  cwd: string,
  args: readonly string[],
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync('git', [...args], {
      cwd,
      env: minimalGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_OP_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, stdout: '', stderr: detail };
  }
}

function hashDirectoryTree(dir: string): string {
  const realRoot = realpathSync(dir);
  const hash = createHash('sha256');
  const files: string[] = [];

  function walk(current: string, prefix: string): void {
    const entries = readdirSync(current, { withFileTypes: true }).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (SKIP_COPY_NAMES.has(entry.name) || entry.name === 'node_modules') continue;
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push(rel);
      } else if (entry.isSymbolicLink()) {
        const target = readlinkSync(full);
        hash.update(`L\0${rel}\0${target}\0`);
      }
    }
  }

  walk(realRoot, '');
  for (const rel of files) {
    const content = readFileSync(join(realRoot, rel));
    hash.update(`F\0${rel}\0${String(content.byteLength)}\0`);
    hash.update(content);
  }
  return `tree:${hash.digest('hex')}`;
}

/**
 * Resolve a deterministic revision identifier for a directory:
 * - Clean Git working tree -> 40-char HEAD commit SHA
 * - Dirty Git tree or plain directory -> deterministic `tree:<sha256>` content hash
 */
function resolveRevisionSha(dir: string): string {
  const absDir = realpathSync(dir);
  const insideGit = runGit(absDir, ['rev-parse', '--is-inside-work-tree']);
  if (insideGit.ok && insideGit.stdout.trim() === 'true') {
    const top = runGit(absDir, ['rev-parse', '--show-toplevel']);
    if (top.ok && realpathSync(top.stdout.trim()) === absDir) {
      const status = runGit(absDir, ['status', '--porcelain']);
      const head = runGit(absDir, ['rev-parse', '--verify', 'HEAD']);
      if (status.ok && status.stdout.trim().length === 0 && head.ok && /^[0-9a-f]{40}$/.test(head.stdout.trim())) {
        return head.stdout.trim();
      }
    }
  }
  return hashDirectoryTree(absDir);
}

/**
 * Build a strictly scrubbed child environment with ZERO ambient secrets.
 * Never spreads `process.env`; forwards only PATH + deterministic locale/UTC + isolated temp dirs + consumer `isolatedEnv`.
 */
function buildIsolatedEnv(params: {
  readonly consumerId: string;
  readonly role: 'base' | 'candidate';
  readonly targetDir: string;
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly isolatedEnv: Readonly<Record<string, string>>;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    TZ: 'UTC',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: params.homeDir,
    XDG_CONFIG_HOME: join(params.homeDir, '.config'),
    XDG_CACHE_HOME: join(params.homeDir, '.cache'),
    TMPDIR: params.tmpDir,
    TEMP: params.tmpDir,
    TMP: params.tmpDir,
    CRATER_CONSUMER_ID: params.consumerId,
    CRATER_TARGET_ROLE: params.role,
    CRATER_TARGET_DIR: params.targetDir,
    CRATER_WORKSPACE_DIR: params.workspaceDir,
  };
  for (const key of Object.keys(params.isolatedEnv).toSorted()) {
    const val = params.isolatedEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

function copyTreeIsolated(src: string, dest: string, splitNodeModules: boolean): void {
  const realSrc = realpathSync(src);
  mkdirSync(dest, { recursive: true });

  function walk(curSrc: string, curDest: string, isRoot: boolean): void {
    const entries = readdirSync(curSrc, { withFileTypes: true }).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (SKIP_COPY_NAMES.has(entry.name)) continue;
      const from = join(curSrc, entry.name);
      const to = join(curDest, entry.name);

      if (isRoot && entry.name === 'node_modules' && entry.isDirectory()) {
        if (!splitNodeModules) {
          symlinkSync(from, to, 'dir');
        } else {
          mkdirSync(to, { recursive: true });
          const nmEntries = readdirSync(from, { withFileTypes: true });
          for (const nm of nmEntries) {
            symlinkSync(join(from, nm.name), join(to, nm.name));
          }
        }
        continue;
      }

      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        walk(from, to, false);
      } else if (entry.isFile()) {
        copyFileSync(from, to);
      } else if (entry.isSymbolicLink()) {
        const rawTarget = readlinkSync(from);
        const resolvedTarget = realpathSync(from);
        if (!isInside(realSrc, resolvedTarget)) {
          throw new Error(`symlink "${entry.name}" escapes source tree`);
        }
        symlinkSync(rawTarget, to);
      }
    }
  }

  walk(realSrc, dest, true);
}

function stageConsumerRepo(
  consumer: CraterConsumer,
  manifestDir: string,
  dest: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const splitNodeModules =
    consumer.targetLinkPath !== undefined &&
    (consumer.targetLinkPath === 'node_modules' || consumer.targetLinkPath.startsWith('node_modules/'));

  if (GIT_URL_RE.test(consumer.repo)) {
    const args = ['clone', '--depth', '1'];
    if (consumer.ref !== undefined) {
      args.push('--branch', consumer.ref);
    }
    args.push('--', consumer.repo, dest);
    const res = runGit(dirname(dest), args);
    if (!res.ok) {
      return { ok: false, error: `git clone failed: ${res.stderr.trim()}` };
    }
    return { ok: true };
  }

  const resolvedRepo = isAbsolute(consumer.repo) ? consumer.repo : resolve(manifestDir, consumer.repo);
  const stat = lstatSync(resolvedRepo, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory()) {
    return { ok: false, error: `consumer repo directory not found: "${consumer.repo}"` };
  }

  if (consumer.ref !== undefined) {
    const archivePath = `${dest}.tar`;
    mkdirSync(dest, { recursive: true });
    const arch = runGit(resolvedRepo, ['archive', '--format=tar', `--output=${archivePath}`, consumer.ref]);
    if (!arch.ok) {
      return { ok: false, error: `git archive "${consumer.ref}" failed: ${arch.stderr.trim()}` };
    }
    try {
      execFileSync('tar', ['-xf', archivePath, '-C', dest], {
        env: minimalGitEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: GIT_OP_TIMEOUT_MS,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `tar extract failed: ${detail}` };
    } finally {
      rmSync(archivePath, { force: true });
    }
    const deps = join(resolvedRepo, 'node_modules');
    if (existsSync(deps) && !existsSync(join(dest, 'node_modules'))) {
      if (!splitNodeModules) {
        symlinkSync(deps, join(dest, 'node_modules'), 'dir');
      } else {
        mkdirSync(join(dest, 'node_modules'), { recursive: true });
        for (const nm of readdirSync(deps, { withFileTypes: true })) {
          symlinkSync(join(deps, nm.name), join(dest, 'node_modules', nm.name));
        }
      }
    }
    return { ok: true };
  }

  try {
    copyTreeIsolated(resolvedRepo, dest, splitNodeModules);
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `failed to stage consumer checkout: ${detail}` };
  }
}

function linkTargetIntoConsumer(
  consumerDir: string,
  targetDir: string,
  targetLinkPath: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const linkAbs = resolve(consumerDir, targetLinkPath);
  if (!isInside(consumerDir, linkAbs)) {
    return { ok: false, error: `targetLinkPath "${targetLinkPath}" escapes consumer checkout` };
  }
  try {
    mkdirSync(dirname(linkAbs), { recursive: true });
    if (lstatSync(linkAbs, { throwIfNoEntry: false }) !== undefined) {
      rmSync(linkAbs, { recursive: true, force: true });
    }
    symlinkSync(targetDir, linkAbs, 'dir');
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `failed to link target at "${targetLinkPath}": ${detail}` };
  }
}

function formatExcerpt(raw: string): string {
  const sanitized = redact(raw).trim();
  if (sanitized.length <= MAX_EXCERPT_CHARS) return sanitized;
  return `${sanitized.slice(0, 1024)}\n...[truncated]...\n${sanitized.slice(-2048)}`;
}

function spawnBoundedCheck(
  checkCmd: string | readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CraterSideResult> {
  return new Promise((done) => {
    const t0 = process.hrtime.bigint();
    const isArrayCmd = Array.isArray(checkCmd);
    const bin = isArrayCmd
      ? checkCmd[0] === 'node'
        ? process.execPath
        : (checkCmd[0] ?? '')
      : '/bin/sh';
    const args = isArrayCmd ? checkCmd.slice(1) : ['-c', checkCmd as string];

    let output = '';
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;

    const child = spawn(bin, args, {
      cwd,
      detached: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killGroup = (): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (groupErr) {
          if (groupErr instanceof Error) {
            child.kill('SIGKILL');
          }
        }
      } else {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);

    const onChunk = (chunk: string): void => {
      if (output.length < MAX_CAPTURE_BYTES) {
        output += chunk.slice(0, MAX_CAPTURE_BYTES - output.length);
      }
    };

    child.stdout.setEncoding('utf8').on('data', onChunk);
    child.stderr.setEncoding('utf8').on('data', onChunk);

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1_000_000));
      const excerpt = formatExcerpt(output);

      if (spawnError !== undefined) {
        done({
          status: 'SETUP_ERROR',
          exitCode: null,
          signal: null,
          durationMs,
          timedOut: false,
          outputExcerpt: excerpt,
          error: `spawn error: ${spawnError}`,
        });
        return;
      }

      if (timedOut) {
        done({
          status: 'TIMEOUT',
          exitCode: code,
          signal: signal ?? 'SIGKILL',
          durationMs,
          timedOut: true,
          outputExcerpt: excerpt,
          error: `exceeded timeoutMs (${String(timeoutMs)}ms)`,
        });
        return;
      }

      if (code === 0 && signal === null) {
        done({
          status: 'PASS',
          exitCode: 0,
          signal: null,
          durationMs,
          timedOut: false,
          outputExcerpt: excerpt,
        });
        return;
      }

      done({
        status: 'FAIL',
        exitCode: code,
        signal,
        durationMs,
        timedOut: false,
        outputExcerpt: excerpt,
      });
    };

    child.on('error', (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

async function runSingleSide(params: {
  readonly consumer: CraterConsumer;
  readonly role: 'base' | 'candidate';
  readonly sourceTargetDir: string;
  readonly manifestDir: string;
}): Promise<CraterSideResult> {
  const t0 = process.hrtime.bigint();
  const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), 'siso-crater-'));
  try {
    const consumerDir = join(tempRoot, 'consumer');
    const targetDir = join(tempRoot, 'target');
    const homeDir = join(tempRoot, 'home');
    const tmpDir = join(tempRoot, 'tmp');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });

    const staged = stageConsumerRepo(params.consumer, params.manifestDir, consumerDir);
    if (!staged.ok) {
      const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1_000_000));
      return {
        status: 'SETUP_ERROR',
        exitCode: null,
        signal: null,
        durationMs,
        timedOut: false,
        outputExcerpt: '',
        error: staged.error,
      };
    }

    try {
      copyTreeIsolated(params.sourceTargetDir, targetDir, false);
    } catch (error) {
      const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1_000_000));
      const detail = error instanceof Error ? error.message : String(error);
      return {
        status: 'SETUP_ERROR',
        exitCode: null,
        signal: null,
        durationMs,
        timedOut: false,
        outputExcerpt: '',
        error: `failed to stage ${params.role} target: ${detail}`,
      };
    }

    if (params.consumer.targetLinkPath !== undefined) {
      const linked = linkTargetIntoConsumer(consumerDir, targetDir, params.consumer.targetLinkPath);
      if (!linked.ok) {
        const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1_000_000));
        return {
          status: 'SETUP_ERROR',
          exitCode: null,
          signal: null,
          durationMs,
          timedOut: false,
          outputExcerpt: '',
          error: linked.error,
        };
      }
    }

    const env = buildIsolatedEnv({
      consumerId: params.consumer.id,
      role: params.role,
      targetDir,
      workspaceDir: consumerDir,
      homeDir,
      tmpDir,
      isolatedEnv: params.consumer.isolatedEnv,
    });

    return await spawnBoundedCheck(params.consumer.checkCmd, consumerDir, env, params.consumer.timeoutMs);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function makeSkippedSide(reason: string): CraterSideResult {
  return {
    status: 'SKIPPED',
    exitCode: null,
    signal: null,
    durationMs: 0,
    timedOut: false,
    outputExcerpt: '',
    error: reason,
  };
}

function assertExistingDir(dir: string, label: string): string {
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new CraterInputError(`${label} must be a non-empty directory path`);
  }
  const abs = resolve(dir);
  const stat = lstatSync(abs, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory()) {
    throw new CraterInputError(`${label} does not exist or is not a directory: "${dir}"`);
  }
  return realpathSync(abs);
}

/**
 * Run Bedrock Crater's external-consumer compatibility gate across all consumers in `manifest`,
 * plus optional built-in disposable archetypes via `opts.archetypeRunner`.
 * Fails closed (`verdict: "BLOCK"`) on any required regression, timeout/setup block, or archetype failure.
 */
export async function runConsumerManifestCrater(
  rawManifest: CraterManifest | unknown,
  opts: RunConsumerCraterOptions,
): Promise<CraterReceipt> {
  const parsed = parseCraterManifest(rawManifest);
  if (!parsed.ok) {
    throw new CraterInputError(parsed.error);
  }
  const manifest = parsed.value;

  const baseDir = assertExistingDir(opts.baseDir, 'baseDir');
  const candidateDir = assertExistingDir(opts.candidateDir, 'candidateDir');
  const manifestDir = opts.manifestDir !== undefined ? resolve(opts.manifestDir) : process.cwd();
  const failFast = opts.failFast === true;
  const strictBaseline = opts.strictBaseline === true;

  const baseSha =
    opts.baseSha !== undefined && opts.baseSha.trim().length > 0
      ? opts.baseSha.trim()
      : resolveRevisionSha(baseDir);
  const candidateSha =
    opts.candidateSha !== undefined && opts.candidateSha.trim().length > 0
      ? opts.candidateSha.trim()
      : resolveRevisionSha(candidateDir);

  let archetypes: CraterArchetypesSummary | undefined;
  if (opts.archetypeRunner !== undefined) {
    const rawArch = opts.archetypeRunner();
    archetypes = {
      ok: rawArch.checks.every((c) => c.ok),
      checks: rawArch.checks.map((c) => ({ id: c.id, ok: c.ok, detail: redact(c.detail) })),
    };
  }

  const results: CraterConsumerResult[] = [];
  const skipConsumersForArchetypeFail = failFast && archetypes !== undefined && !archetypes.ok;

  if (!skipConsumersForArchetypeFail) {
    for (const consumer of manifest.consumers) {
      const base = await runSingleSide({
        consumer,
        role: 'base',
        sourceTargetDir: baseDir,
        manifestDir,
      });

      const candidate =
        base.status === 'SETUP_ERROR'
          ? makeSkippedSide('skipped candidate because base setup failed')
          : base.status === 'TIMEOUT'
            ? makeSkippedSide('skipped candidate because base timed out')
            : await runSingleSide({
                consumer,
                role: 'candidate',
                sourceTargetDir: candidateDir,
                manifestDir,
              });

      const classification = classifyConsumer(base, candidate, consumer.required, strictBaseline);
      const consumerResult: CraterConsumerResult = {
        id: consumer.id,
        repo: consumer.repo,
        required: consumer.required,
        outcome: classification.outcome,
        blocking: classification.blocking,
        blockReason: classification.blockReason,
        durationMs: base.durationMs + candidate.durationMs,
        base,
        candidate,
        note: classification.note,
      };

      results.push(consumerResult);
      opts.onConsumerDone?.(consumerResult);

      if (failFast && consumerResult.blocking) {
        break;
      }
    }
  }

  const summary = summarizeResults(results, manifest.consumers.length, archetypes);
  const hasBlock =
    summary.blockingConsumers.length > 0 ||
    summary.archetypeFailures > 0 ||
    (archetypes !== undefined && !archetypes.ok);
  const verdict: CraterVerdict = hasBlock ? 'BLOCK' : 'ALLOW';

  const body: CraterReceiptBody = {
    schema: CRATER_RECEIPT_SCHEMA,
    ...(manifest.name !== undefined ? { manifestName: manifest.name } : {}),
    verdict,
    baseSha,
    candidateSha,
    failFast,
    ...(archetypes !== undefined ? { archetypes } : {}),
    summary,
    consumers: results,
  };

  const digest = computeReceiptSha256(body);
  const signature = opts.signingKey !== undefined ? signReceiptBody(body, opts.signingKey) : undefined;
  const receipt: CraterReceipt = {
    ...body,
    sha256: digest,
    ...(signature !== undefined ? { signature } : {}),
  };

  const selfCheck = verifyCraterReceipt(receipt, opts.signingKey);
  if (!selfCheck.ok) {
    throw new Error(`crater-consumers internal error: generated invalid receipt (${selfCheck.error})`);
  }

  return selfCheck.value;
}
