// Planted-fault tests for locator.ts: every check goes RED on the defect it exists to catch and GREEN on a clean input.
// Run: TZ=UTC node --test packages/think/locator.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { parseJson } from '../contract/contract.api.ts';
import {
  ABSENCE_REASONS,
  TruthUpgradeError,
  assertNoSilentTruthUpgrade,
  auditCatalogAbsence,
  auditDerivedVerdicts,
  auditTruthHeader,
  checkTruthTransition,
  deriveVerdict,
  locatorProblems,
  makeLocatorRef,
  parseLocatorRef,
  sha256Hex,
  verifyAbsenceReceipt,
  verifyLocatorMember,
  verifyLocatorSlice,
  verifyRangeBytes,
  type Band,
  type LocatorRef,
  type MemberRef,
  type TruthEvidence,
  type TruthLevel,
  type VerdictItem,
} from './locator.ts';

// ---- fixture: an uncompressed container of per-member gzip blobs (the book-library layout) ----------------------------

const TEXTS = ['Call me reader. Some years ago...', 'It was the best of builds, it was the worst of builds.', 'In the beginning was the index.'];
const MEMBERS = TEXTS.map((t) => gzipSync(Buffer.from(t, 'utf8')));
const CONTAINER = Buffer.concat(MEMBERS);
const CONTAINER_SHA = sha256Hex(CONTAINER);

function memberRefs(container: Uint8Array): MemberRef[] {
  const refs: MemberRef[] = [];
  let offset = 0;
  for (const [i, m] of MEMBERS.entries()) {
    const text = Buffer.from(TEXTS[i] ?? '', 'utf8');
    refs.push({
      ...makeLocatorRef('books-0001.tar', container, offset, m.length),
      compression: 'gzip',
      uncompressedLength: text.length,
      contentSha256: sha256Hex(text),
    });
    offset += m.length;
  }
  return refs;
}
const REFS = memberRefs(CONTAINER);
const ref = (i: number): MemberRef => {
  const r = REFS[i];
  if (r === undefined) throw new Error(`no ref ${i}`);
  return r;
};
const codeOf = (v: { readonly ok: boolean; readonly code?: string }): string => (v.ok ? 'ok' : (v.code ?? 'missing-code'));

test('locator: clean container verifies every member and returns the exact text', () => {
  for (const [i, r] of REFS.entries()) {
    const v = verifyLocatorMember(CONTAINER, r, CONTAINER_SHA);
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(Buffer.from(v.bytes).toString('utf8'), TEXTS[i]);
  }
  assert.equal(verifyLocatorSlice(CONTAINER, ref(1)).ok, true);
  assert.equal(verifyRangeBytes(MEMBERS[2] ?? new Uint8Array(), ref(2)).ok, true);
});

test('locator: every planted fault is named by its own code, in verification order', () => {
  const flipped = Buffer.from(CONTAINER);
  flipped[ref(1).offset + 12] = (flipped[ref(1).offset + 12] ?? 0) ^ 0xff;
  assert.equal(codeOf(verifyLocatorMember(undefined, ref(0))), 'asset_missing');
  assert.equal(codeOf(verifyLocatorMember(flipped, ref(1), CONTAINER_SHA)), 'container_sha256_mismatch');
  assert.equal(codeOf(verifyLocatorMember(flipped, ref(1))), 'member_sha256_mismatch');
  assert.equal(codeOf(verifyLocatorMember(CONTAINER.subarray(0, CONTAINER.length - 5), ref(2))), 'short_range_read');
  assert.equal(codeOf(verifyLocatorSlice(CONTAINER.subarray(0, CONTAINER.length - 1), ref(2))), 'short_range_read');
  assert.equal(codeOf(verifyLocatorMember(CONTAINER, { ...ref(1), offset: ref(1).offset + 1 })), 'member_sha256_mismatch');

  // A corrupted member whose ref was re-hashed after corruption passes the range hash, so decompression must catch it.
  const broken = Buffer.from(CONTAINER);
  broken.fill(0x41, ref(0).offset + 10, ref(0).offset + ref(0).length);
  const rehashed: MemberRef = { ...ref(0), sha256: sha256Hex(broken.subarray(ref(0).offset, ref(0).offset + ref(0).length)) };
  assert.equal(codeOf(verifyLocatorMember(broken, rehashed)), 'decompression_failed');

  assert.equal(codeOf(verifyLocatorMember(CONTAINER, { ...ref(2), uncompressedLength: ref(2).uncompressedLength + 1 })), 'uncompressed_length_mismatch');
  assert.equal(codeOf(verifyLocatorMember(CONTAINER, { ...ref(2), contentSha256: sha256Hex('a silent re-scan') })), 'content_sha256_mismatch');
  assert.equal(codeOf(verifyRangeBytes((MEMBERS[2] ?? new Uint8Array()).subarray(1), ref(2))), 'short_range_read');
});

test('locator: malformed refs are refused before any byte is read', () => {
  const bad: readonly unknown[] = [
    null, [], { asset: '', offset: 0, length: 1, sha256: CONTAINER_SHA }, { asset: 'a', offset: -1, length: 1, sha256: CONTAINER_SHA },
    { asset: 'a', offset: 0, length: 1.5, sha256: CONTAINER_SHA }, { asset: 'a', offset: 0, length: 1, sha256: CONTAINER_SHA.toUpperCase() },
    { asset: 'a', offset: 0, length: 1, sha256: 'abc' },
  ];
  for (const v of bad) assert.ok(locatorProblems(v).length > 0, JSON.stringify(v));
  const forged: LocatorRef = { asset: 'a', offset: 0, length: -3, sha256: '00' };
  assert.equal(codeOf(verifyLocatorSlice(CONTAINER, forged)), 'invalid_ref');
  const zstd: MemberRef = { ...ref(0) };
  Reflect.set(zstd, 'compression', 'zstd');
  assert.equal(codeOf(verifyLocatorMember(CONTAINER, zstd)), 'invalid_ref');
  assert.ok(locatorProblems(parseJson('{"asset":"a","offset":0,"length":-3,"sha256":"00"}')).length === 2);
  assert.throws(() => parseLocatorRef('{"asset":"a","offset":"0","length":1}'), /offset must be.*sha256 must be/);
  assert.throws(() => makeLocatorRef('a', CONTAINER, CONTAINER.length, 1), RangeError);
  const round = parseLocatorRef(JSON.stringify({ asset: 'a', offset: 0, length: 4, sha256: sha256Hex(CONTAINER.subarray(0, 4)) }));
  assert.equal(verifyLocatorSlice(CONTAINER, round).ok, true);
});

// ---- absence receipts ---------------------------------------------------------------------------------------------------

const NOW = '2026-12-10T00:00:00Z';
const RECEIPT = { id: 'c-0042', reason: 'gated-404', checkedAt: '2026-11-30T09:15:00Z', method: 'GET source page', evidence: 'HTTP 404 behind sign-in' };

test('absence: a complete, fresh receipt passes; each planted gap is named', () => {
  assert.deepEqual(verifyAbsenceReceipt(RECEIPT, NOW), { ok: true, findings: [] });
  const codes = (r: unknown, maxAge?: number): string[] => verifyAbsenceReceipt(r, NOW, maxAge).findings.map((f) => f.code);
  assert.deepEqual(codes('nope'), ['invalid_receipt']);
  assert.deepEqual(codes({ ...RECEIPT, reason: 'it was gone' }), ['unknown_reason']);
  assert.deepEqual(codes({ ...RECEIPT, method: ' ' }), ['missing_method']);
  assert.deepEqual(codes({ ...RECEIPT, evidence: undefined }), ['missing_evidence']);
  assert.deepEqual(codes({ ...RECEIPT, checkedAt: '30 Nov 2026' }), ['bad_timestamp']);
  assert.deepEqual(codes({ ...RECEIPT, checkedAt: '2027-01-01T00:00:00Z' }), ['future_check']);
  assert.deepEqual(codes(RECEIPT, 5), ['stale_receipt']);
  assert.deepEqual(codes({ id: '', reason: 'gated-404', checkedAt: NOW, method: 'm', evidence: 'e' }), ['invalid_receipt']);
  assert.throws(() => verifyAbsenceReceipt(RECEIPT, '2026-12-10'), RangeError);
  assert.equal(ABSENCE_REASONS.length, new Set(ABSENCE_REASONS).size);
});

test('absence: the catalog audit catches silent gaps, contradicted receipts and orphans', () => {
  const rows = [{ id: 'a', present: true }, { id: 'b', present: false }, { id: 'c', present: false }, { id: 'd', present: true }];
  assert.deepEqual(auditCatalogAbsence(rows, [{ id: 'b' }, { id: 'c' }]), []);
  assert.deepEqual(auditCatalogAbsence(rows, [{ id: 'c' }, { id: 'd' }, { id: 'zz' }]), [
    { id: 'b', code: 'silent_absence' },
    { id: 'd', code: 'contradicted_receipt' },
    { id: 'zz', code: 'orphan_receipt' },
  ]);
});

// ---- four-truth header --------------------------------------------------------------------------------------------------

const HASH: TruthEvidence = { kind: 'hash', ref: makeLocatorRef('vendor-doc.pdf', CONTAINER, 0, 8) };
const LOG: TruthEvidence = { kind: 'primary-log', ref: makeLocatorRef('bench-run.jsonl', CONTAINER, 8, 8) };
const REPRO: TruthEvidence = { kind: 'reproduction', ref: makeLocatorRef('repro-run.jsonl', CONTAINER, 16, 8), independent: true };
const CITE: TruthEvidence = { kind: 'citation', ref: 'https://example.com/benchmark' };

test('truth: a vendor claim never becomes a research conclusion by repetition', () => {
  const codes = (from: TruthLevel, to: TruthLevel, ev: readonly TruthEvidence[]): string[] =>
    checkTruthTransition(from, to, ev).findings.map((f) => f.code);
  assert.deepEqual(codes('source-asserted', 'research-conclusion', []), ['silent_upgrade']);
  assert.deepEqual(codes('source-asserted', 'research-conclusion', [CITE, CITE, CITE]), ['silent_upgrade']);
  assert.deepEqual(codes('source-asserted', 'research-conclusion', [HASH]), ['missing_evidence_kind']);
  assert.deepEqual(codes('source-asserted', 'research-conclusion', [HASH, { ...REPRO, independent: false }]), ['self_reproduction']);
  assert.deepEqual(codes('custody', 'record', [{ kind: 'primary-log', ref: 'a/path/not/a/locator.log' }]), ['unsourced_evidence', 'missing_evidence_kind']);
  assert.deepEqual(codes('source-asserted', 'research-conclusion', [REPRO]), ['missing_evidence_kind']);
  assert.deepEqual(codes('source-asserted', 'research-conclusion', [HASH, REPRO]), []);
  assert.deepEqual(codes('source-asserted', 'custody', [HASH]), []);
  assert.deepEqual(codes('custody', 'record', [LOG]), []);
  assert.equal(checkTruthTransition('research-conclusion', 'source-asserted', []).direction, 'down');
  assert.equal(checkTruthTransition('record', 'record', []).ok, true);
  const holder: { to: TruthLevel } = { to: 'record' };
  Reflect.set(holder, 'to', 'gospel');
  assert.deepEqual(codes('source-asserted', holder.to, [LOG]), ['unknown_level']);
});

test('truth: the assert form throws a typed error that names every finding', () => {
  assert.doesNotThrow(() => assertNoSilentTruthUpgrade('source-asserted', 'research-conclusion', [HASH, REPRO]));
  assert.throws(
    () => assertNoSilentTruthUpgrade('source-asserted', 'record', [CITE]),
    (e: unknown) => e instanceof TruthUpgradeError && e.findings.length === 1 && /silent_upgrade/.test(e.message),
  );
});

test('truth: a header audit flags every claim whose own evidence cannot carry its declared level', () => {
  const findings = auditTruthHeader([
    { id: 'c2', claim: 'Tool X is 10x faster', level: 'research-conclusion', evidence: [CITE] },
    { id: 'c1', claim: 'Our run took 41 s', level: 'record', evidence: [LOG] },
    { id: 'c3', claim: 'The vendor says 10x', level: 'source-asserted', evidence: [CITE] },
    { id: 'c0', claim: 'We hold the doc', level: 'custody', evidence: [] },
  ]);
  assert.deepEqual(findings.map((f) => `${f.id}:${f.code}`), ['c0:silent_upgrade', 'c2:silent_upgrade']);
});

// ---- evidence-over-verdict auditor --------------------------------------------------------------------------------------

const BANDS: readonly Band[] = [{ verdict: 'C', min: 0 }, { verdict: 'A', min: 80 }, { verdict: 'B', min: 50 }];

test('verdicts: derivation picks the highest matching band and rejects bad bands', () => {
  assert.equal(deriveVerdict(80, BANDS), 'A');
  assert.equal(deriveVerdict(79.9, BANDS), 'B');
  assert.equal(deriveVerdict(-1, BANDS), null);
  assert.throws(() => deriveVerdict(1, []), RangeError);
  assert.throws(() => deriveVerdict(1, [{ verdict: 'A', min: 1 }, { verdict: 'A', min: 2 }]), /duplicate/);
  assert.throws(() => deriveVerdict(1, [{ verdict: 'A', min: Number.NaN }]), RangeError);
});

test('verdicts: planted drift is counted exactly; clean labels are silent', () => {
  const items: VerdictItem[] = [];
  for (let i = 0; i < 100; i += 1) {
    const evidence = i % 3 === 0 ? 90 : i % 3 === 1 ? 60 : 10;
    const honest = evidence >= 80 ? 'A' : evidence >= 50 ? 'B' : 'C';
    items.push({ id: `p${String(i).padStart(3, '0')}`, storedVerdict: i < 20 && honest !== 'A' ? 'A' : honest, evidence });
  }
  const planted = items.filter((x, i) => i < 20 && x.storedVerdict === 'A' && (x.evidence ?? 0) < 80).length;
  const r = auditDerivedVerdicts(items, BANDS);
  assert.equal(r.contradictions, planted);
  assert.equal(r.contradictionRate, Math.round((planted / 100) * 10_000) / 10_000);
  assert.equal(r.findings.every((f) => f.code === 'verdict_contradiction' && f.stored === 'A' && f.derived !== 'A'), true);
  assert.equal(r.recommendation, 'derive-on-read');
  const relabelled = items.map((x) => ({ id: x.id, evidence: x.evidence, storedVerdict: deriveVerdict(x.evidence ?? 0, BANDS) ?? 'C' }));
  const clean = auditDerivedVerdicts(relabelled, BANDS);
  assert.equal(clean.contradictions, 0);
  assert.deepEqual(clean.findings, []);
  assert.deepEqual(JSON.stringify(auditDerivedVerdicts(items, BANDS)), JSON.stringify(r));
});

test('verdicts: missing evidence and unknown labels are reported, never guessed', () => {
  const r = auditDerivedVerdicts([
    { id: 'x', storedVerdict: 'A', evidence: null },
    { id: 'y', storedVerdict: 'S-tier', evidence: 99 },
    { id: 'z', storedVerdict: 'B', evidence: Number.NaN },
  ], BANDS);
  assert.deepEqual(r.findings.map((f) => `${f.id}:${f.code}`), ['x:missing_evidence', 'y:unknown_verdict', 'z:missing_evidence']);
  assert.equal(r.measured, 0);
  assert.equal(r.contradictionRate, 0);
});

test('verdicts: a scorer that would flatten the catalog is flagged and the fix is withheld', () => {
  // Curated labels spread across three bands; a weak scorer puts almost every item in the middle band.
  const items: VerdictItem[] = [];
  for (let i = 0; i < 200; i += 1) {
    const stored = i < 150 ? 'A' : i < 195 ? 'B' : 'C';
    items.push({ id: `w${String(i).padStart(3, '0')}`, storedVerdict: stored, evidence: i === 0 ? 85 : 60 });
  }
  const r = auditDerivedVerdicts(items, BANDS);
  assert.equal(r.scorerCollapse, true);
  assert.equal(r.recommendation, 'report-only');
  assert.equal(r.findings[0]?.code, 'scorer_collapse');
  assert.deepEqual(r.derivedDistribution, { A: 1, B: 199 });
  assert.equal(auditDerivedVerdicts(items.slice(0, 10), BANDS).scorerCollapse, false);
  assert.equal(auditDerivedVerdicts(items, BANDS, { collapseShare: 1.01 }).scorerCollapse, false);
  // A catalog whose curated labels already agree on one band is uniform, not collapsed.
  const uniform = auditDerivedVerdicts(items.map((x) => ({ id: x.id, storedVerdict: 'B', evidence: 60 })), BANDS);
  assert.equal(uniform.scorerCollapse, false);
  assert.equal(uniform.recommendation, 'derive-on-read');
});
