// Canonical outcome receipt contract (siso.outcome-receipt/1): strict fail-closed validation and single-line
// JSONL formatting for gate/trial verdicts. Pure, zero dependencies; refuses unknown fields, prompt/PII fields,
// and any leaked credential detected by secret-patterns.ts.
import { err, ok, type Parsed } from './brand.ts';
import { isoDay } from './narrow.ts';
import { findSecrets } from './secret-patterns.ts';
import { isRecord, unknownKeys } from './strict-json.ts';

export const OUTCOME_RECEIPT_SCHEMA = 'siso.outcome-receipt/1' as const;

export type OutcomeReceiptVerdict = 'pass' | 'fail' | 'refused';

export interface OutcomeReceipt {
  readonly schema: typeof OUTCOME_RECEIPT_SCHEMA;
  readonly ts: string;
  readonly repo: string;
  readonly head_sha: string;
  readonly role: string;
  readonly verdict: OutcomeReceiptVerdict;
  readonly gate: string;
  readonly duration_ms: number;
  readonly checks_passed: number;
  readonly checks_failed: number;
  readonly reason?: string;
  readonly artifact_sha256?: string;
}

const ALLOWED_KEYS = [
  'schema', 'ts', 'repo', 'head_sha', 'role', 'verdict', 'gate',
  'duration_ms', 'checks_passed', 'checks_failed', 'reason', 'artifact_sha256',
] as const;

const VERDICTS: ReadonlySet<string> = new Set<OutcomeReceiptVerdict>(['pass', 'fail', 'refused']);
const BANNED_KEY_RE = new RegExp(
  '(?:prompt|secret|token|passw(?:or)?d|api[_-]?key|credential|email|phone|ssn|pii|transcript|messages|cookie|auth|private[_-]?key|access[_-]?key)',
  'i',
);
const TS_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const GATE_RE = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const AUTH_HEADER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const HOME_PATH_RE = /(?:^|[\s"'(=])\/(?:Users|home)\/[^\s/"')]+/i;

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = TS_RE.exec(value);
  if (!m) return false;
  const day = m[1] ?? '';
  if (isoDay(day) === null) return false;
  const hour = Number(m[2]), minute = Number(m[3]), second = Number(m[4]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isVerdict(value: unknown): value is OutcomeReceiptVerdict {
  return typeof value === 'string' && VERDICTS.has(value);
}

function detectLeak(text: string): string | null {
  const hits = findSecrets(text);
  if (hits.length > 0) return `secret (${hits[0]?.id ?? 'secret'})`;
  if (AUTH_HEADER_RE.test(text)) return 'secret (auth-header)';
  if (EMAIL_RE.test(text)) return 'pii (email)';
  if (SSN_RE.test(text)) return 'pii (ssn)';
  if (HOME_PATH_RE.test(text)) return 'pii (home-path)';
  return null;
}

/** Validate untrusted data as a canonical `siso.outcome-receipt/1` record (strict fail-closed). */
export function validateOutcomeReceipt(value: unknown): Parsed<OutcomeReceipt> {
  if (!isRecord(value)) return err('outcome-receipt: expected JSON object');

  for (const key of Object.keys(value)) {
    if (BANNED_KEY_RE.test(key)) return err(`outcome-receipt: forbidden sensitive/prompt/PII field "${key}"`);
  }
  const extra = unknownKeys(value, ALLOWED_KEYS);
  if (extra.length > 0) return err(`outcome-receipt: unknown field(s): ${extra.join(', ')}`);

  const schema = value['schema'];
  if (schema !== OUTCOME_RECEIPT_SCHEMA) return err(`outcome-receipt: expected schema "${OUTCOME_RECEIPT_SCHEMA}"`);

  const ts = value['ts'];
  if (!isUtcTimestamp(ts)) return err('outcome-receipt: ts must be a valid UTC ISO-8601 timestamp');

  const repo = value['repo'];
  if (typeof repo !== 'string' || repo.length === 0 || repo.length > 200 || repo.includes('..') || !REPO_RE.test(repo)) {
    return err('outcome-receipt: repo must be a valid owner/repo or slug');
  }

  const headSha = value['head_sha'];
  if (typeof headSha !== 'string' || !SHA_RE.test(headSha)) {
    return err('outcome-receipt: head_sha must be 7-64 lowercase hex characters');
  }

  const label = value['role'];
  if (typeof label !== 'string' || !ROLE_RE.test(label)) {
    return err('outcome-receipt: role must be a non-empty safe identifier');
  }

  const verdict = value['verdict'];
  if (!isVerdict(verdict)) return err('outcome-receipt: verdict must be pass, fail, or refused');

  const gate = value['gate'];
  if (typeof gate !== 'string' || !GATE_RE.test(gate)) {
    return err('outcome-receipt: gate must be a non-empty safe identifier');
  }

  const durationMs = value['duration_ms'];
  if (!isNonNegInt(durationMs)) return err('outcome-receipt: duration_ms must be a non-negative safe integer');

  const checksPassed = value['checks_passed'];
  if (!isNonNegInt(checksPassed)) return err('outcome-receipt: checks_passed must be a non-negative safe integer');

  const checksFailed = value['checks_failed'];
  if (!isNonNegInt(checksFailed)) return err('outcome-receipt: checks_failed must be a non-negative safe integer');

  const rawReason = value['reason'];
  let reason: string | undefined;
  if (rawReason !== undefined) {
    if (typeof rawReason !== 'string' || rawReason.trim().length === 0 || rawReason.length > 512 || /[\0\r\n]/.test(rawReason)) {
      return err('outcome-receipt: reason must be a single-line non-empty string (<= 512 chars)');
    }
    reason = rawReason;
  }

  const rawArtifact = value['artifact_sha256'];
  let artifactSha256: string | undefined;
  if (rawArtifact !== undefined) {
    if (typeof rawArtifact !== 'string' || !SHA256_RE.test(rawArtifact)) {
      return err('outcome-receipt: artifact_sha256 must be 64 lowercase hex characters');
    }
    artifactSha256 = rawArtifact;
  }

  const receipt: OutcomeReceipt = {
    schema: OUTCOME_RECEIPT_SCHEMA,
    ts,
    repo,
    head_sha: headSha,
    role: label,
    verdict,
    gate,
    duration_ms: durationMs,
    checks_passed: checksPassed,
    checks_failed: checksFailed,
    ...(reason !== undefined ? { reason } : {}),
    ...(artifactSha256 !== undefined ? { artifact_sha256: artifactSha256 } : {}),
  };

  for (const fieldVal of [ts, repo, headSha, label, gate, reason, artifactSha256]) {
    if (fieldVal === undefined) continue;
    const leak = detectLeak(fieldVal);
    if (leak !== null) return err(`outcome-receipt: refused due to leaked ${leak}`);
  }
  const serialized = formatOutcomeReceiptLine(receipt);
  const wholeLeak = detectLeak(serialized);
  if (wholeLeak !== null) return err(`outcome-receipt: refused due to leaked ${wholeLeak}`);

  return ok(receipt);
}

/** Format a validated outcome receipt as a single canonical JSONL line (no trailing newline). */
export function formatOutcomeReceiptLine(r: OutcomeReceipt): string {
  return JSON.stringify({
    schema: r.schema,
    ts: r.ts,
    repo: r.repo,
    head_sha: r.head_sha,
    role: r.role,
    verdict: r.verdict,
    gate: r.gate,
    duration_ms: r.duration_ms,
    checks_passed: r.checks_passed,
    checks_failed: r.checks_failed,
    ...(r.reason !== undefined ? { reason: r.reason } : {}),
    ...(r.artifact_sha256 !== undefined ? { artifact_sha256: r.artifact_sha256 } : {}),
  });
}
