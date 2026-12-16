// Locator, four-truth and evidence-over-verdict physics, harvested from three years of book, asset and catalog banks.
// Zero runtime deps (node:crypto and node:zlib only), pure functions, no clock reads: callers pass `nowIso`.
//   1. Locator pattern: LocatorRef { asset, offset, length, sha256 } addresses an exact byte range inside an externalised
//      asset; verification stops at the first failure and names it. Absence receipts make a missing payload say why.
//   2. Four-truth header: source-asserted < custody < record < research-conclusion. A claim moves up only with evidence
//      of the kind the target level needs; repetition and citation never promote.
//   3. Evidence over verdict: stored tier/verdict labels are audited against a fresh derivation from measured evidence.
//      The audit reports and never auto-corrects; if a derivation would collapse almost everything into one band, the
//      scorer is flagged as untrustworthy instead (a visible contradiction is better than invisible flatness).
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { isRecord, parseJson } from '../contract/contract.api.ts';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY_MS = 86_400_000;

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isByteCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isSha = (v: unknown): v is string => typeof v === 'string' && SHA256_HEX.test(v);
const byId = <T extends { readonly id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---------------------------------------------------------------------------------------------------------------------
// 1. Locator pattern
// ---------------------------------------------------------------------------------------------------------------------

/** An exact byte range inside an externalised asset, pinned by the SHA-256 of those bytes. */
export interface LocatorRef {
  readonly asset: string;
  readonly offset: number;
  readonly length: number;
  readonly sha256: string;
}

/** A compressed member inside an uncompressed container: the range is the member, contentSha256 the decompressed bytes. */
export interface MemberRef extends LocatorRef {
  readonly compression: 'gzip' | 'none';
  readonly uncompressedLength: number;
  readonly contentSha256: string;
}

export type LocatorCode =
  | 'invalid_ref' | 'asset_missing' | 'container_sha256_mismatch' | 'short_range_read' | 'member_sha256_mismatch'
  | 'decompression_failed' | 'uncompressed_length_mismatch' | 'content_sha256_mismatch';

export type LocatorVerdict =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly code: LocatorCode; readonly detail: string };

const fail = (code: LocatorCode, detail: string): LocatorVerdict => ({ ok: false, code, detail });

/** Every problem with an untrusted locator value; [] means it is a well-formed LocatorRef. */
export function locatorProblems(v: unknown): readonly string[] {
  if (!isRecord(v)) return ['locator must be an object'];
  const problems: string[] = [];
  if (!isNonEmpty(v['asset'])) problems.push('asset must be a non-empty string');
  if (!isByteCount(v['offset'])) problems.push('offset must be a non-negative safe integer');
  if (!isByteCount(v['length'])) problems.push('length must be a non-negative safe integer');
  if (!isSha(v['sha256'])) problems.push('sha256 must be 64 lowercase hex chars');
  return problems;
}

export function isLocatorRef(v: unknown): v is LocatorRef {
  return locatorProblems(v).length === 0;
}

/** Parse locator JSON text through the one JSON door; throws with every problem named. */
export function parseLocatorRef(text: string): LocatorRef {
  const v = parseJson(text);
  const problems = locatorProblems(v);
  if (!isRecord(v) || problems.length > 0) throw new Error(`invalid LocatorRef: ${problems.join('; ')}`);
  const { asset, offset, length, sha256 } = v;
  if (!isNonEmpty(asset) || !isByteCount(offset) || !isByteCount(length) || !isSha(sha256)) throw new Error('invalid LocatorRef');
  return { asset, offset, length, sha256 };
}

/** Build the ref for a range of an asset you hold (the indexer side of the pattern). */
export function makeLocatorRef(asset: string, buf: Uint8Array, offset: number, length: number): LocatorRef {
  if (!isByteCount(offset) || !isByteCount(length) || offset + length > buf.length) {
    throw new RangeError(`range ${offset}+${length} is outside a ${buf.length}-byte asset`);
  }
  return { asset, offset, length, sha256: sha256Hex(buf.subarray(offset, offset + length)) };
}

/** Verify a slice of a whole asset you hold: the range must exist and hash to ref.sha256. */
export function verifyLocatorSlice(buf: Uint8Array | undefined, ref: LocatorRef): LocatorVerdict {
  const problems = locatorProblems(ref);
  if (problems.length > 0) return fail('invalid_ref', problems.join('; '));
  if (buf === undefined) return fail('asset_missing', `asset ${ref.asset} is not available`);
  const end = ref.offset + ref.length;
  if (end > buf.length) return fail('short_range_read', `wanted bytes ${ref.offset}..${end}, asset has ${buf.length}`);
  const bytes = buf.subarray(ref.offset, end);
  const actual = sha256Hex(bytes);
  if (actual !== ref.sha256) return fail('member_sha256_mismatch', `expected ${ref.sha256}, got ${actual}`);
  return { ok: true, bytes };
}

/** Verify the body of an HTTP range read: exactly ref.length bytes that hash to ref.sha256. */
export function verifyRangeBytes(bytes: Uint8Array, ref: LocatorRef): LocatorVerdict {
  const problems = locatorProblems(ref);
  if (problems.length > 0) return fail('invalid_ref', problems.join('; '));
  if (bytes.length !== ref.length) return fail('short_range_read', `expected ${ref.length} bytes, got ${bytes.length}`);
  const actual = sha256Hex(bytes);
  if (actual !== ref.sha256) return fail('member_sha256_mismatch', `expected ${ref.sha256}, got ${actual}`);
  return { ok: true, bytes };
}

/**
 * Full member check, in the order that names the first real failure: asset present, container hash (when pinned),
 * range, member hash, decompression, uncompressed length, content hash. Returns the decompressed content.
 */
export function verifyLocatorMember(container: Uint8Array | undefined, ref: MemberRef, containerSha256?: string): LocatorVerdict {
  const problems = [...locatorProblems(ref)];
  if (ref.compression !== 'gzip' && ref.compression !== 'none') problems.push('compression must be gzip or none');
  if (!isByteCount(ref.uncompressedLength)) problems.push('uncompressedLength must be a non-negative safe integer');
  if (!isSha(ref.contentSha256)) problems.push('contentSha256 must be 64 lowercase hex chars');
  if (containerSha256 !== undefined && !isSha(containerSha256)) problems.push('containerSha256 must be 64 lowercase hex chars');
  if (problems.length > 0) return fail('invalid_ref', problems.join('; '));
  if (container === undefined) return fail('asset_missing', `asset ${ref.asset} is not available`);
  if (containerSha256 !== undefined) {
    const actual = sha256Hex(container);
    if (actual !== containerSha256) return fail('container_sha256_mismatch', `expected ${containerSha256}, got ${actual}`);
  }
  const slice = verifyLocatorSlice(container, ref);
  if (!slice.ok) return slice;
  let content: Uint8Array;
  if (ref.compression === 'gzip') {
    try {
      content = gunzipSync(slice.bytes);
    } catch (error) {
      return fail('decompression_failed', error instanceof Error ? error.message : String(error));
    }
  } else {
    content = slice.bytes;
  }
  if (content.length !== ref.uncompressedLength) {
    return fail('uncompressed_length_mismatch', `expected ${ref.uncompressedLength} bytes, got ${content.length}`);
  }
  const actual = sha256Hex(content);
  if (actual !== ref.contentSha256) return fail('content_sha256_mismatch', `expected ${ref.contentSha256}, got ${actual}`);
  return { ok: true, bytes: content };
}

// ---- absence receipts --------------------------------------------------------------------------------------------------

export const ABSENCE_REASONS = [
  'gated-404', 'soft-404', 'parse-failure', 'no-licence', 'removed-upstream', 'security-hold', 'out-of-budget',
] as const;
export type AbsenceReason = (typeof ABSENCE_REASONS)[number];
const REASON_SET: ReadonlySet<string> = new Set(ABSENCE_REASONS);

/** Why a payload is not held: closed reason, ISO-UTC check time, how it was checked and what was seen. */
export interface AbsenceReceipt {
  readonly id: string;
  readonly reason: AbsenceReason;
  readonly checkedAt: string;
  readonly method: string;
  readonly evidence: string;
}

export type AbsenceCode =
  | 'invalid_receipt' | 'unknown_reason' | 'missing_method' | 'missing_evidence' | 'bad_timestamp' | 'future_check' | 'stale_receipt';
export interface AbsenceFinding { readonly code: AbsenceCode; readonly detail: string }
export interface AbsenceVerdict { readonly ok: boolean; readonly findings: readonly AbsenceFinding[] }

const parseIsoUtc = (v: unknown): number | null => {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
};

/** Check one untrusted receipt against `nowIso`; a receipt older than maxAgeDays must be re-probed, not trusted. */
export function verifyAbsenceReceipt(receipt: unknown, nowIso: string, maxAgeDays = 90): AbsenceVerdict {
  const now = parseIsoUtc(nowIso);
  if (now === null) throw new RangeError(`nowIso must be ISO-8601 UTC, got ${nowIso}`);
  if (!isRecord(receipt)) return { ok: false, findings: [{ code: 'invalid_receipt', detail: 'receipt must be an object' }] };
  const findings: AbsenceFinding[] = [];
  if (!isNonEmpty(receipt['id'])) findings.push({ code: 'invalid_receipt', detail: 'id must be a non-empty string' });
  const reason = receipt['reason'];
  if (typeof reason !== 'string' || !REASON_SET.has(reason)) {
    findings.push({ code: 'unknown_reason', detail: `reason ${String(reason)} is not one of ${ABSENCE_REASONS.join(', ')}` });
  }
  if (!isNonEmpty(receipt['method'])) findings.push({ code: 'missing_method', detail: 'say how absence was checked' });
  if (!isNonEmpty(receipt['evidence'])) findings.push({ code: 'missing_evidence', detail: 'say what the check saw' });
  const at = parseIsoUtc(receipt['checkedAt']);
  if (at === null) findings.push({ code: 'bad_timestamp', detail: 'checkedAt must be ISO-8601 UTC' });
  else if (at > now) findings.push({ code: 'future_check', detail: `checkedAt is after ${nowIso}` });
  else if ((now - at) / DAY_MS > maxAgeDays) findings.push({ code: 'stale_receipt', detail: `older than ${maxAgeDays} days: re-probe` });
  return { ok: findings.length === 0, findings };
}

export type CatalogAbsenceCode = 'silent_absence' | 'contradicted_receipt' | 'orphan_receipt';
export interface CatalogAbsenceFinding { readonly id: string; readonly code: CatalogAbsenceCode }

/** Every row is either present or explained: no silent gaps, no receipt for a row we hold, no receipt for an unknown row. */
export function auditCatalogAbsence(
  rows: readonly { readonly id: string; readonly present: boolean }[],
  receipts: readonly { readonly id: string }[],
): readonly CatalogAbsenceFinding[] {
  const explained = new Set(receipts.map((r) => r.id));
  const known = new Set(rows.map((r) => r.id));
  const findings: CatalogAbsenceFinding[] = [];
  for (const row of rows) {
    if (!row.present && !explained.has(row.id)) findings.push({ id: row.id, code: 'silent_absence' });
    if (row.present && explained.has(row.id)) findings.push({ id: row.id, code: 'contradicted_receipt' });
  }
  for (const id of explained) if (!known.has(id)) findings.push({ id, code: 'orphan_receipt' });
  return findings.toSorted((a, b) => byId(a, b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. Four-truth header and anti-promotion guard
// ---------------------------------------------------------------------------------------------------------------------

export const TRUTH_LEVELS = ['record', 'custody', 'source-asserted', 'research-conclusion'] as const;
export type TruthLevel = (typeof TRUTH_LEVELS)[number];

/** Promotion strength: what an author asserts < we hold the artefact by hash < we hold a primary log < independently reproduced. */
export const TRUTH_RANK: Readonly<Record<TruthLevel, number>> = {
  'source-asserted': 0, custody: 1, record: 2, 'research-conclusion': 3,
};

export type EvidenceKind = 'citation' | 'hash' | 'primary-log' | 'reproduction';
export interface TruthEvidence {
  readonly kind: EvidenceKind;
  /** Where it lives: a LocatorRef for bytes we hold, or a URL / path for a citation. */
  readonly ref: LocatorRef | string;
  /** Reproductions only: true when run by someone other than the source that asserted the claim. */
  readonly independent?: boolean;
}

/** The evidence kinds a claim needs to stand at each level (citations never appear: repetition is not evidence). */
export const REQUIRED_EVIDENCE: Readonly<Record<TruthLevel, readonly EvidenceKind[]>> = {
  'source-asserted': [],
  custody: ['hash'],
  record: ['primary-log'],
  'research-conclusion': ['reproduction', 'hash'],
};

export type TruthCode = 'unknown_level' | 'silent_upgrade' | 'missing_evidence_kind' | 'unsourced_evidence' | 'self_reproduction';
export interface TruthFinding { readonly code: TruthCode; readonly detail: string }
export interface TruthVerdict { readonly ok: boolean; readonly direction: 'up' | 'same' | 'down'; readonly findings: readonly TruthFinding[] }

const TRUTH_SET: ReadonlySet<string> = new Set(TRUTH_LEVELS);
export const isTruthLevel = (v: unknown): v is TruthLevel => typeof v === 'string' && TRUTH_SET.has(v);

const evidenceSourced = (e: TruthEvidence): boolean =>
  e.kind === 'citation' ? isNonEmpty(e.ref) || isLocatorRef(e.ref) : isLocatorRef(e.ref);

/** Pure check of a level change. Downgrades and same-level moves always pass; an upgrade needs the target's evidence kinds. */
export function checkTruthTransition(from: TruthLevel, to: TruthLevel, evidence: readonly TruthEvidence[]): TruthVerdict {
  if (!isTruthLevel(from) || !isTruthLevel(to)) {
    return { ok: false, direction: 'same', findings: [{ code: 'unknown_level', detail: `levels are ${TRUTH_LEVELS.join(' | ')}` }] };
  }
  const delta = TRUTH_RANK[to] - TRUTH_RANK[from];
  if (delta <= 0) return { ok: true, direction: delta === 0 ? 'same' : 'down', findings: [] };
  const findings: TruthFinding[] = [];
  const usable = evidence.filter((e) => e.kind !== 'citation');
  if (usable.length === 0) {
    const cited = evidence.length > 0 ? ` (${evidence.length} citation(s) do not count)` : '';
    findings.push({ code: 'silent_upgrade', detail: `${from} -> ${to} with no evidence${cited}` });
    return { ok: false, direction: 'up', findings };
  }
  for (const e of usable) {
    if (!evidenceSourced(e)) findings.push({ code: 'unsourced_evidence', detail: `${e.kind} evidence needs a valid LocatorRef` });
    if (e.kind === 'reproduction' && e.independent !== true) {
      findings.push({ code: 'self_reproduction', detail: 'a reproduction by the asserting source is not independent' });
    }
  }
  const held = new Set(usable.filter(evidenceSourced).map((e) => e.kind));
  for (const kind of REQUIRED_EVIDENCE[to]) {
    if (!held.has(kind)) findings.push({ code: 'missing_evidence_kind', detail: `${to} needs ${kind} evidence` });
  }
  return { ok: findings.length === 0, direction: 'up', findings };
}

export class TruthUpgradeError extends Error {
  readonly findings: readonly TruthFinding[];
  constructor(from: TruthLevel, to: TruthLevel, findings: readonly TruthFinding[]) {
    super(`refused ${from} -> ${to}: ${findings.map((f) => `${f.code} (${f.detail})`).join('; ')}`);
    this.name = 'TruthUpgradeError';
    this.findings = findings;
  }
}

/** Throws TruthUpgradeError when a claim would move up a level without the evidence that level needs. */
export function assertNoSilentTruthUpgrade(from: TruthLevel, to: TruthLevel, evidence: readonly TruthEvidence[]): void {
  const verdict = checkTruthTransition(from, to, evidence);
  if (!verdict.ok) throw new TruthUpgradeError(from, to, verdict.findings);
}

/** A claim as it appears in a report: its declared level and the evidence it carries. */
export interface TruthClaim { readonly id: string; readonly claim: string; readonly level: TruthLevel; readonly evidence: readonly TruthEvidence[] }
export interface ClaimFinding extends TruthFinding { readonly id: string }

/** Audit a four-truth header: every declared level must be reachable from source-asserted with the claim's own evidence. */
export function auditTruthHeader(claims: readonly TruthClaim[]): readonly ClaimFinding[] {
  const out: ClaimFinding[] = [];
  for (const c of claims) {
    for (const f of checkTruthTransition('source-asserted', c.level, c.evidence).findings) out.push({ id: c.id, ...f });
  }
  return out.toSorted((a, b) => byId(a, b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. Evidence-over-verdict contradiction auditor
// ---------------------------------------------------------------------------------------------------------------------

/** A verdict band: an item whose evidence is >= min earns this verdict (highest matching band wins). */
export interface Band { readonly verdict: string; readonly min: number }
/** A stored label beside the measured evidence it should have come from (null = never measured). */
export interface VerdictItem { readonly id: string; readonly storedVerdict: string; readonly evidence: number | null }

export type AuditCode = 'verdict_contradiction' | 'missing_evidence' | 'unknown_verdict' | 'scorer_collapse';
export interface AuditFinding {
  readonly id: string;
  readonly code: AuditCode;
  readonly stored?: string;
  readonly derived?: string;
  readonly evidence?: number;
}
export interface AuditOptions {
  /** Share of items in one derived band at which the scorer is called collapsed. Default 0.95. */
  readonly collapseShare?: number;
  /** Fewer measured items than this never trip the collapse check. Default 20. */
  readonly minItemsForCollapse?: number;
}
export interface AuditReport {
  readonly checked: number;
  readonly measured: number;
  readonly contradictions: number;
  /** contradictions / measured, rounded to 4 places; 0 when nothing was measured. */
  readonly contradictionRate: number;
  readonly storedDistribution: Readonly<Record<string, number>>;
  readonly derivedDistribution: Readonly<Record<string, number>>;
  readonly scorerCollapse: boolean;
  /** derive-on-read when the scorer is sound; report-only when applying it would flatten the catalog. */
  readonly recommendation: 'derive-on-read' | 'report-only';
  readonly findings: readonly AuditFinding[];
}

/** Bands sorted high to low after validation; throws on empty, duplicate or non-finite bands. */
export function normalizeBands(bands: readonly Band[]): readonly Band[] {
  if (bands.length === 0) throw new RangeError('at least one band is required');
  const seen = new Set<string>();
  for (const b of bands) {
    if (!isNonEmpty(b.verdict) || !Number.isFinite(b.min)) throw new RangeError(`bad band ${JSON.stringify(b)}`);
    if (seen.has(b.verdict)) throw new RangeError(`duplicate band ${b.verdict}`);
    seen.add(b.verdict);
  }
  return bands.toSorted((a, b) => b.min - a.min);
}

/** The verdict the evidence earns, or null when it is below every band. */
export function deriveVerdict(evidence: number, bands: readonly Band[]): string | null {
  for (const b of normalizeBands(bands)) if (evidence >= b.min) return b.verdict;
  return null;
}

const tally = (values: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const v of values.toSorted()) out[v] = (out[v] ?? 0) + 1;
  return out;
};

/**
 * Recompute every stored verdict from its evidence and report each disagreement. Never rewrites the stored label:
 * if the derived distribution puts >= collapseShare of measured items in one band while the stored labels do not,
 * the scorer is flagged (scorer_collapse) and the recommendation is report-only.
 */
export function auditDerivedVerdicts(items: readonly VerdictItem[], bands: readonly Band[], options: AuditOptions = {}): AuditReport {
  const sorted = normalizeBands(bands);
  const collapseShare = options.collapseShare ?? 0.95;
  const minItems = options.minItemsForCollapse ?? 20;
  const known = new Set(sorted.map((b) => b.verdict));
  const findings: AuditFinding[] = [];
  const stored: string[] = [];
  const derived: string[] = [];
  let contradictions = 0;
  for (const item of items) {
    if (!known.has(item.storedVerdict)) {
      findings.push({ id: item.id, code: 'unknown_verdict', stored: item.storedVerdict });
      continue;
    }
    if (item.evidence === null || !Number.isFinite(item.evidence)) {
      findings.push({ id: item.id, code: 'missing_evidence', stored: item.storedVerdict });
      continue;
    }
    const d = deriveVerdict(item.evidence, sorted) ?? 'below-all-bands';
    stored.push(item.storedVerdict);
    derived.push(d);
    if (d !== item.storedVerdict) {
      contradictions += 1;
      findings.push({ id: item.id, code: 'verdict_contradiction', stored: item.storedVerdict, derived: d, evidence: item.evidence });
    }
  }
  const storedDistribution = tally(stored);
  const derivedDistribution = tally(derived);
  const measured = derived.length;
  const share = (dist: Record<string, number>): number => (measured === 0 ? 0 : Math.max(0, ...Object.values(dist)) / measured);
  const scorerCollapse = measured >= minItems && share(derivedDistribution) >= collapseShare && share(storedDistribution) < collapseShare;
  if (scorerCollapse) findings.push({ id: '*', code: 'scorer_collapse' });
  return {
    checked: items.length,
    measured,
    contradictions,
    contradictionRate: measured === 0 ? 0 : Math.round((contradictions / measured) * 10_000) / 10_000,
    storedDistribution,
    derivedDistribution,
    scorerCollapse,
    recommendation: scorerCollapse ? 'report-only' : 'derive-on-read',
    findings: findings.toSorted((a, b) => byId(a, b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)),
  };
}
