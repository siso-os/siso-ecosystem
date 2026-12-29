// Planted-fault and clean tests for the deterministic regulatory breach notification gate (siso.breach-notice/1).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseStrictJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-compliance.ts';
import {
  BREACH_NOTICE_SCHEMA,
  BREACH_REGIME_CLOCKS,
  SUPPORTED_BREACH_REGIMES,
  evaluateBreachNotice,
  parseBreachNotice,
  parseIsoTimestampMs,
} from './index.ts';
import type { BreachNoticeRecord, Finding } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();

const CLEAN_RECORD: BreachNoticeRecord = {
  schema: BREACH_NOTICE_SCHEMA,
  incidentId: 'INC-2026-0042',
  regimes: ['EU-GDPR', 'UK-GDPR', 'VN-LAW-91-2025', 'VN-DECREE-13-2023'],
  detectedAtIso: '2026-01-15T10:00:00Z',
  notifiedAtIso: '2026-01-17T18:00:00Z', // 56h (< 72h)
  riskLevel: 'high',
  dataCategories: ['pii', 'financial'],
  encryptedAtRest: false,
  approximateSubjectCount: 1250,
  dpoContact: 'dpo@corp.example',
  containmentSteps: ['Revoked compromised API tokens', 'Isolated affected database read replica'],
  auditTimeline: [
    { atIso: '2026-01-15T10:00:00Z', event: 'Unauthorized export detected', digest: 'sha256:a1b2c3d4e5f60718293a4b5c6d7e8f90' },
    { atIso: '2026-01-15T11:15:00Z', event: 'Credentials rotated and host isolated', digest: 'sha256:11223344556677889900aabbccddeeff' },
    { atIso: '2026-01-17T18:00:00Z', event: 'Supervisory authority notice filed', digest: 'sha256:fedcba98765432100123456789abcdef' },
  ],
  dataSubjectNoticeSent: true,
  dataSubjectNotifiedAtIso: '2026-01-17T20:00:00Z',
};

const makeRecord = (overrides: Partial<BreachNoticeRecord> = {}): BreachNoticeRecord => ({
  ...CLEAN_RECORD,
  ...overrides,
});

test('breach: statutory clock catalog encodes GDPR, UK GDPR, VN Law 91, VN Decree 13, HIPAA, and PCI-DSS', () => {
  assert.equal(SUPPORTED_BREACH_REGIMES.length, 6);
  assert.equal(BREACH_REGIME_CLOCKS['EU-GDPR'].authorityDeadlineHours, 72);
  assert.equal(BREACH_REGIME_CLOCKS['UK-GDPR'].authorityDeadlineHours, 72);
  assert.equal(BREACH_REGIME_CLOCKS['VN-LAW-91-2025'].authorityDeadlineHours, 72);
  assert.equal(BREACH_REGIME_CLOCKS['VN-DECREE-13-2023'].authorityDeadlineHours, 72);
  assert.equal(BREACH_REGIME_CLOCKS['US-HIPAA'].authorityDeadlineHours, 60 * 24);
  assert.equal(BREACH_REGIME_CLOCKS['PCI-DSS'].authorityDeadlineHours, 24);
  assert.ok(parseIsoTimestampMs('2026-01-15T10:00:00Z') !== null);
  assert.equal(parseIsoTimestampMs('2026-01-15'), null);
});

test('breach: clean compliant multi-regime notice passes with zero findings', () => {
  const parsed = parseBreachNotice(CLEAN_RECORD);
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(evaluateBreachNotice(parsed.value), []);
});

test('breach: fails closed when GDPR / UK GDPR / Vietnam 72h clock is exceeded', () => {
  const late = makeRecord({
    detectedAtIso: '2026-01-15T10:00:00Z',
    notifiedAtIso: '2026-01-18T10:01:00Z', // 72h 1m
  });
  const found = evaluateBreachNotice(late);
  assert.deepEqual(rules(found), ['breach-notice/sla-breached']);
  assert.equal(found.length, 4);

  const exact72h = makeRecord({
    detectedAtIso: '2026-01-15T10:00:00Z',
    notifiedAtIso: '2026-01-18T10:00:00Z', // exactly 72.00h
  });
  assert.deepEqual(evaluateBreachNotice(exact72h), []);
});

test('breach: enforces PCI-DSS 24h and HIPAA 60-day clocks independently across multi-regime incidents', () => {
  const pciLateHipaaOk = makeRecord({
    regimes: ['PCI-DSS', 'US-HIPAA'],
    dataCategories: ['payment_card', 'health'],
    detectedAtIso: '2026-01-01T00:00:00Z',
    notifiedAtIso: '2026-01-02T02:00:00Z', // 26h (> 24h PCI-DSS, < 1440h HIPAA)
    dataSubjectNotifiedAtIso: '2026-01-01T20:00:00Z',
  });
  const foundPci = evaluateBreachNotice(pciLateHipaaOk);
  assert.deepEqual(rules(foundPci), ['breach-notice/sla-breached']);
  assert.equal(foundPci.length, 1);
  assert.equal(foundPci[0]?.at, 'regimes.PCI-DSS');

  const hipaaLate = makeRecord({
    regimes: ['US-HIPAA'],
    dataCategories: ['health'],
    detectedAtIso: '2026-01-01T00:00:00Z',
    notifiedAtIso: '2026-03-03T01:00:00Z', // 61 days + 1h (> 60d)
    dataSubjectNotifiedAtIso: '2026-01-10T00:00:00Z',
  });
  assert.deepEqual(rules(evaluateBreachNotice(hipaaLate)), ['breach-notice/sla-breached']);
});

test('breach: fails closed when unnotified incident exceeds nowIso deadline or omits deterministic nowIso', () => {
  const { notifiedAtIso: _drop, ...unnotifiedBase } = CLEAN_RECORD;

  const missingClock = evaluateBreachNotice(unnotifiedBase);
  assert.deepEqual(rules(missingClock), ['breach-notice/missing-clock']);

  const withinWindow = evaluateBreachNotice(unnotifiedBase, { nowIso: '2026-01-16T10:00:00Z' }); // 24h
  assert.deepEqual(withinWindow, []);

  const overdue = evaluateBreachNotice(unnotifiedBase, { nowIso: '2026-01-19T10:00:00Z' }); // 96h
  assert.deepEqual(rules(overdue), ['breach-notice/unnotified-overdue']);
  assert.equal(overdue.length, 4);
});

test('breach: rejects clock anomalies where notification or nowIso precedes detectedAtIso', () => {
  const backdated = makeRecord({
    detectedAtIso: '2026-01-15T10:00:00Z',
    notifiedAtIso: '2026-01-15T09:00:00Z',
  });
  assert.deepEqual(rules(evaluateBreachNotice(backdated)), ['breach-notice/clock-anomaly']);

  const invalidTs = makeRecord({ detectedAtIso: '2026-01-15 10:00:00' });
  assert.deepEqual(rules(evaluateBreachNotice(invalidTs)), ['breach-notice/invalid-timestamp']);
});

test('breach: fails closed when high-risk, special-category, or unencrypted-PII breach omits data-subject notice', () => {
  const highRiskNoSub = makeRecord({ riskLevel: 'high', encryptedAtRest: true, dataCategories: ['pii'], dataSubjectNoticeSent: false });
  assert.deepEqual(rules(evaluateBreachNotice(highRiskNoSub)), ['breach-notice/missing-subject-notice']);

  const specialCatNoSub = makeRecord({
    riskLevel: 'low',
    encryptedAtRest: true,
    dataCategories: ['biometric'],
    dataSubjectNoticeSent: false,
  });
  assert.deepEqual(rules(evaluateBreachNotice(specialCatNoSub)), ['breach-notice/missing-subject-notice']);

  const unencryptedPiiNoSub = makeRecord({
    riskLevel: 'low',
    encryptedAtRest: false,
    dataCategories: ['pii'],
    dataSubjectNoticeSent: false,
  });
  assert.deepEqual(rules(evaluateBreachNotice(unencryptedPiiNoSub)), ['breach-notice/missing-subject-notice']);

  const lowEncryptedNonSpecial = makeRecord({
    riskLevel: 'low',
    encryptedAtRest: true,
    dataCategories: ['pii'],
    dataSubjectNoticeSent: false,
  });
  assert.deepEqual(evaluateBreachNotice(lowEncryptedNonSpecial), []);

  const lateSubject = makeRecord({
    regimes: ['EU-GDPR'],
    dataSubjectNoticeSent: true,
    dataSubjectNotifiedAtIso: '2026-01-19T10:00:00Z', // 96h > 72h
  });
  assert.deepEqual(rules(evaluateBreachNotice(lateSubject)), ['breach-notice/subject-sla-breached']);
});

test('breach: enforces encryption exemption key-non-compromise proof and regime eligibility', () => {
  const verifiedGdpr = makeRecord({
    regimes: ['EU-GDPR', 'UK-GDPR'],
    riskLevel: 'high',
    encryptedAtRest: true,
    dataCategories: ['pii'],
    dataSubjectNoticeSent: false,
    encryptionExemption: {
      claimed: true,
      algorithm: 'AES-256-GCM',
      keyNonCompromiseVerified: true,
      keyNonCompromiseProof: 'kms-audit:sha256:9f86d081884c7d659a2feaa0c55ad015',
    },
  });
  assert.deepEqual(evaluateBreachNotice(verifiedGdpr), []);

  const missingProof = makeRecord({
    regimes: ['EU-GDPR'],
    encryptedAtRest: true,
    dataSubjectNoticeSent: false,
    encryptionExemption: {
      claimed: true,
      algorithm: 'AES-256-GCM',
      keyNonCompromiseVerified: true,
      keyNonCompromiseProof: 'TBD',
    },
  });
  assert.deepEqual(rules(evaluateBreachNotice(missingProof)), [
    'breach-notice/missing-subject-notice',
    'breach-notice/unverified-encryption-exemption',
  ]);

  const unverifiedKey = makeRecord({
    regimes: ['EU-GDPR'],
    encryptedAtRest: true,
    dataSubjectNoticeSent: false,
    encryptionExemption: {
      claimed: true,
      algorithm: 'AES-256-GCM',
      keyNonCompromiseVerified: false,
      keyNonCompromiseProof: 'kms-audit:sha256:9f86d081884c7d659a2feaa0c55ad015',
    },
  });
  assert.deepEqual(rules(evaluateBreachNotice(unverifiedKey)), [
    'breach-notice/missing-subject-notice',
    'breach-notice/unverified-encryption-exemption',
  ]);

  const vnNoExemption = makeRecord({
    regimes: ['VN-DECREE-13-2023'],
    encryptedAtRest: true,
    dataSubjectNoticeSent: false,
    encryptionExemption: {
      claimed: true,
      algorithm: 'AES-256-GCM',
      keyNonCompromiseVerified: true,
      keyNonCompromiseProof: 'kms-audit:sha256:9f86d081884c7d659a2feaa0c55ad015',
    },
  });
  assert.deepEqual(rules(evaluateBreachNotice(vnNoExemption)), ['breach-notice/missing-subject-notice']);
});

test('breach: fails closed when mandatory dossier fields or cryptographic audit timeline are missing or disordered', () => {
  const emptyDossier = makeRecord({
    incidentId: '',
    dataCategories: [],
    approximateSubjectCount: 0,
    dpoContact: '',
    containmentSteps: [],
    auditTimeline: [],
  });
  assert.deepEqual(rules(evaluateBreachNotice(emptyDossier)), [
    'breach-notice/invalid-subject-count',
    'breach-notice/missing-audit-timeline',
    'breach-notice/missing-containment',
    'breach-notice/missing-data-categories',
    'breach-notice/missing-dpo-contact',
    'breach-notice/missing-incident-id',
  ]);

  const badTimeline = makeRecord({
    auditTimeline: [
      { atIso: '2026-01-16T10:00:00Z', event: 'Containment completed', digest: 'sha256:1122334455667788' },
      { atIso: '2026-01-15T10:00:00Z', event: 'Detection event', digest: '' },
    ],
  });
  assert.deepEqual(rules(evaluateBreachNotice(badTimeline)), ['breach-notice/missing-timeline-digest', 'breach-notice/timeline-order']);
});

test('breach: parseBreachNotice refuses wrong schema, unknown keys, and unknown regimes', () => {
  assert.deepEqual(rules(parseBreachNotice({ schema: 'wrong/1' }).findings), ['breach-notice/config']);
  assert.deepEqual(rules(parseBreachNotice({ ...CLEAN_RECORD, unknownFlag: true }).findings), ['breach-notice/config']);
  assert.deepEqual(rules(parseBreachNotice({ ...CLEAN_RECORD, regimes: ['MARS-GDPR'] }).findings), ['breach-notice/config']);
});

test('breach CLI: exits 0 when compliant, 1 on SLA/completeness findings with --now & --json, and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-breach-'));
  try {
    const run = (...argv: string[]): readonly [number, string] => {
      const out: string[] = [];
      return [
        main(argv, (t) => {
          out.push(t);
        }),
        out.join(''),
      ];
    };
    const cleanFile = join(dir, 'clean.json');
    writeFileSync(cleanFile, JSON.stringify(CLEAN_RECORD));
    assert.deepEqual(run('breach', '--config', cleanFile), [0, 'breach: clean\n']);

    const { notifiedAtIso: _drop, ...unnotified } = CLEAN_RECORD;
    const unnotifiedFile = join(dir, 'unnotified.json');
    writeFileSync(unnotifiedFile, JSON.stringify(unnotified));

    assert.deepEqual(run('breach', '--config', unnotifiedFile, '--now', '2026-01-16T10:00:00Z'), [0, 'breach: clean\n']);

    const [lateCode, lateOut] = run('breach', '--config', unnotifiedFile, '--now', '2026-01-20T10:00:00Z', '--json');
    assert.equal(lateCode, 1);
    const parsed = parseStrictJson(lateOut);
    assert.equal(parsed.ok, true);
    const report = parsed.value as { readonly ok: boolean; readonly check: string; readonly findings: readonly Finding[] };
    assert.equal(report.ok, false);
    assert.equal(report.check, 'breach');
    assert.deepEqual(rules(report.findings), ['breach-notice/unnotified-overdue']);

    assert.equal(run('breach')[0], 2);
    assert.equal(run('breach', '--config', join(dir, 'missing.json'))[0], 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
