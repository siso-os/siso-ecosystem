// Deterministic regulatory breach notification SLA & completeness gate (siso.breach-notice/1).
// Engineering compliance checks against public statutory clocks; not legal advice.
import { finder, oneOf, optionalStrings, readConfig, rows } from './finding.ts';
import type { Finding } from './finding.ts';

export const BREACH_NOTICE_SCHEMA = 'siso.breach-notice/1';

export type BreachRegimeId = 'EU-GDPR' | 'UK-GDPR' | 'VN-LAW-91-2025' | 'VN-DECREE-13-2023' | 'US-HIPAA' | 'PCI-DSS';
export type BreachRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type BreachDataCategory =
  | 'pii'
  | 'special_category'
  | 'health'
  | 'biometric'
  | 'financial'
  | 'payment_card'
  | 'government_id'
  | 'credentials'
  | 'children'
  | 'other';

export interface BreachRegimeClock {
  readonly id: BreachRegimeId;
  readonly statute: string;
  /** Statutory maximum hours from detection to regulator/supervisory authority notice. */
  readonly authorityDeadlineHours: number;
  /** Statutory maximum hours from detection to data-subject notice when triggered. */
  readonly subjectDeadlineHours: number;
  /** Whether encryption with verified key non-compromise can exempt data-subject notice. */
  readonly allowsEncryptionSubjectExemption: boolean;
}

/** Public statutory breach notification clocks. Engineering checks only, not legal advice. */
export const BREACH_REGIME_CLOCKS: Readonly<Record<BreachRegimeId, BreachRegimeClock>> = {
  'EU-GDPR': {
    id: 'EU-GDPR',
    statute: 'GDPR Art. 33 / Art. 34',
    authorityDeadlineHours: 72,
    subjectDeadlineHours: 72,
    allowsEncryptionSubjectExemption: true,
  },
  'UK-GDPR': {
    id: 'UK-GDPR',
    statute: 'UK GDPR Art. 33 / Art. 34',
    authorityDeadlineHours: 72,
    subjectDeadlineHours: 72,
    allowsEncryptionSubjectExemption: true,
  },
  'VN-LAW-91-2025': {
    id: 'VN-LAW-91-2025',
    statute: 'Vietnam Law 91/2025/QH15 (PDPL)',
    authorityDeadlineHours: 72,
    subjectDeadlineHours: 72,
    allowsEncryptionSubjectExemption: false,
  },
  'VN-DECREE-13-2023': {
    id: 'VN-DECREE-13-2023',
    statute: 'Vietnam Decree 13/2023/ND-CP Art. 23',
    authorityDeadlineHours: 72,
    subjectDeadlineHours: 72,
    allowsEncryptionSubjectExemption: false,
  },
  'US-HIPAA': {
    id: 'US-HIPAA',
    statute: 'HIPAA Breach Notification Rule (45 CFR 164.400-414)',
    authorityDeadlineHours: 60 * 24,
    subjectDeadlineHours: 60 * 24,
    allowsEncryptionSubjectExemption: true,
  },
  'PCI-DSS': {
    id: 'PCI-DSS',
    statute: 'PCI-DSS v4.0 Incident Response (Immediate / 24h)',
    authorityDeadlineHours: 24,
    subjectDeadlineHours: 24,
    allowsEncryptionSubjectExemption: false,
  },
};

export const SUPPORTED_BREACH_REGIMES: readonly BreachRegimeId[] = [
  'EU-GDPR',
  'UK-GDPR',
  'VN-LAW-91-2025',
  'VN-DECREE-13-2023',
  'US-HIPAA',
  'PCI-DSS',
];

export interface BreachTimelineEvent {
  readonly atIso: string;
  readonly event: string;
  /** Cryptographic hash or immutable audit log reference (e.g. sha256:... or kms-audit-id). */
  readonly digest: string;
}

export interface BreachEncryptionExemption {
  readonly claimed: boolean;
  readonly algorithm: string;
  readonly keyNonCompromiseVerified: boolean;
  readonly keyNonCompromiseProof: string;
}

export interface BreachNoticeRecord {
  readonly schema: typeof BREACH_NOTICE_SCHEMA;
  readonly incidentId: string;
  readonly regimes: readonly BreachRegimeId[];
  readonly detectedAtIso: string;
  readonly notifiedAtIso?: string;
  readonly nowIso?: string;
  readonly riskLevel: BreachRiskLevel;
  readonly dataCategories: readonly BreachDataCategory[];
  readonly encryptedAtRest: boolean;
  readonly approximateSubjectCount: number;
  readonly dpoContact: string;
  readonly containmentSteps: readonly string[];
  readonly auditTimeline: readonly BreachTimelineEvent[];
  readonly dataSubjectNoticeSent: boolean;
  readonly dataSubjectNotifiedAtIso?: string;
  readonly encryptionExemption?: BreachEncryptionExemption;
}

export interface BreachEvaluationOptions {
  /** Override deterministic evaluation clock (ISO-8601 UTC/offset) when record is unnotified. */
  readonly nowIso?: string;
}

const REGIME_RE = /^(?:EU-GDPR|UK-GDPR|VN-LAW-91-2025|VN-DECREE-13-2023|US-HIPAA|PCI-DSS)$/;
const CATEGORY_RE = /^(?:pii|special_category|health|biometric|financial|payment_card|government_id|credentials|children|other)$/;
const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
const SPECIAL_CATEGORIES = new Set<BreachDataCategory>([
  'special_category',
  'health',
  'biometric',
  'financial',
  'payment_card',
  'government_id',
  'credentials',
  'children',
]);
const WEAK_CIPHERS = new Set(['none', 'plain', 'plaintext', 'rot13', 'base64', 'md5', 'sha1', 'des', '3des', 'rc4', 'xor']);
const PLACEHOLDER_PROOF = /^(?:todo|tbd|none|n\/a|na|pending|unknown|placeholder|test)$/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const INCIDENT_ID_RE = /^[A-Za-z0-9._:-]{3,128}$/;
const DIGEST_RE = /^[A-Za-z0-9:._/-]{8,128}$/;
const TEXT_ANY = /^[\s\S]{0,500}$/;
const HOUR_MS = 3_600_000;
const find = finder('Complete the regulatory breach notice dossier and dispatch required notices within statutory deadlines.');

const isBreachRegimeId = (v: string): v is BreachRegimeId => REGIME_RE.test(v);
const isBreachCategory = (v: string): v is BreachDataCategory => CATEGORY_RE.test(v);

/** Parses strict ISO-8601 timestamp with explicit timezone (Z or +/-HH:MM) into epoch milliseconds, or null. */
export function parseIsoTimestampMs(iso: string): number | null {
  const trimmed = iso.trim();
  if (!ISO_UTC_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/** Parses and validates a `siso.breach-notice/1` JSON payload, failing closed on unknown keys or invalid types. */
export function parseBreachNotice(raw: unknown): { readonly value: BreachNoticeRecord; readonly findings: readonly Finding[] } {
  const topKeys = [
    'schema',
    'incidentId',
    'regimes',
    'detectedAtIso',
    'notifiedAtIso',
    'nowIso',
    'riskLevel',
    'dataCategories',
    'encryptedAtRest',
    'approximateSubjectCount',
    'dpoContact',
    'containmentSteps',
    'auditTimeline',
    'dataSubjectNoticeSent',
    'dataSubjectNotifiedAtIso',
    'encryptionExemption',
  ];
  const timelineKeys = ['atIso', 'event', 'digest'];
  const exemptionKeys = ['claimed', 'algorithm', 'keyNonCompromiseVerified', 'keyNonCompromiseProof'];

  return readConfig(raw, 'breach-notice/config', topKeys, (s, o): BreachNoticeRecord => {
    s.str(o, 'schema', '', /^siso\.breach-notice\/1$/);
    const incidentId = s.str(o, 'incidentId', '', TEXT_ANY, '');
    const rawRegimes = optionalStrings(s, o, 'regimes', '', REGIME_RE);
    const regimes: BreachRegimeId[] = rawRegimes.filter(isBreachRegimeId);
    const detectedAtIso = s.str(o, 'detectedAtIso', '', TEXT_ANY, '');
    const notifiedAtIso = o['notifiedAtIso'] === undefined ? undefined : s.str(o, 'notifiedAtIso', '', TEXT_ANY);
    const nowIso = o['nowIso'] === undefined ? undefined : s.str(o, 'nowIso', '', TEXT_ANY);
    const riskLevel = o['riskLevel'] === undefined ? 'high' : oneOf(s, o, 'riskLevel', '', RISK_LEVELS);
    const rawCategories = optionalStrings(s, o, 'dataCategories', '', CATEGORY_RE);
    const dataCategories: BreachDataCategory[] = rawCategories.filter(isBreachCategory);
    const encryptedAtRest = s.bool(o, 'encryptedAtRest', '', false);
    const approximateSubjectCount = s.int(o, 'approximateSubjectCount', '', 0, 1_000_000_000, 0);
    const dpoContact = s.str(o, 'dpoContact', '', TEXT_ANY, '');
    const containmentSteps = optionalStrings(s, o, 'containmentSteps', '', TEXT_ANY);
    const auditTimeline =
      o['auditTimeline'] === undefined
        ? []
        : rows(s, o, 'auditTimeline', timelineKeys, (r, at): BreachTimelineEvent => ({
            atIso: s.str(r, 'atIso', at, TEXT_ANY, ''),
            event: s.str(r, 'event', at, TEXT_ANY, ''),
            digest: s.str(r, 'digest', at, TEXT_ANY, ''),
          }));
    const dataSubjectNoticeSent = s.bool(o, 'dataSubjectNoticeSent', '', false);
    const dataSubjectNotifiedAtIso =
      o['dataSubjectNotifiedAtIso'] === undefined ? undefined : s.str(o, 'dataSubjectNotifiedAtIso', '', TEXT_ANY);
    const encryptionExemption =
      o['encryptionExemption'] === undefined
        ? undefined
        : ((): BreachEncryptionExemption => {
            const ex = s.obj(o['encryptionExemption'], 'encryptionExemption.', exemptionKeys);
            return {
              claimed: s.bool(ex, 'claimed', 'encryptionExemption.', false),
              algorithm: s.str(ex, 'algorithm', 'encryptionExemption.', TEXT_ANY, ''),
              keyNonCompromiseVerified: s.bool(ex, 'keyNonCompromiseVerified', 'encryptionExemption.', false),
              keyNonCompromiseProof: s.str(ex, 'keyNonCompromiseProof', 'encryptionExemption.', TEXT_ANY, ''),
            };
          })();

    return {
      schema: BREACH_NOTICE_SCHEMA,
      incidentId,
      regimes,
      detectedAtIso,
      ...(notifiedAtIso === undefined ? {} : { notifiedAtIso }),
      ...(nowIso === undefined ? {} : { nowIso }),
      riskLevel,
      dataCategories,
      encryptedAtRest,
      approximateSubjectCount,
      dpoContact,
      containmentSteps,
      auditTimeline,
      dataSubjectNoticeSent,
      ...(dataSubjectNotifiedAtIso === undefined ? {} : { dataSubjectNotifiedAtIso }),
      ...(encryptionExemption === undefined ? {} : { encryptionExemption }),
    };
  });
}

function validateEncryptionExemption(record: BreachNoticeRecord, out: Finding[]): boolean {
  const ex = record.encryptionExemption;
  if (ex === undefined || !ex.claimed) return false;

  const reasons: string[] = [];
  if (!record.encryptedAtRest) reasons.push('encryptedAtRest is false');
  const algo = ex.algorithm.trim().toLowerCase();
  if (algo === '' || WEAK_CIPHERS.has(algo)) reasons.push(`algorithm "${ex.algorithm}" is missing or cryptographically weak`);
  if (!ex.keyNonCompromiseVerified) reasons.push('keyNonCompromiseVerified is not true');
  const proof = ex.keyNonCompromiseProof.trim();
  if (proof.length < 8 || PLACEHOLDER_PROOF.test(proof)) {
    reasons.push('keyNonCompromiseProof is missing, too short, or a placeholder');
  }

  if (reasons.length > 0) {
    out.push(
      find(
        'breach-notice/unverified-encryption-exemption',
        'encryptionExemption',
        `encryption exemption claimed without verified key-non-compromise proof (${reasons.join('; ')})`,
        'Provide strong encryption metadata, set keyNonCompromiseVerified=true, and attach an immutable KMS/HSM audit proof digest.',
      ),
    );
    return false;
  }
  return true;
}

function validateMandatoryFields(record: BreachNoticeRecord, out: Finding[]): void {
  if (!INCIDENT_ID_RE.test(record.incidentId.trim())) {
    out.push(
      find(
        'breach-notice/missing-incident-id',
        'incidentId',
        'incidentId is missing or invalid',
        'Set a unique incident identifier (3..128 alphanumeric/.-:_ characters, e.g. INC-2026-0042).',
      ),
    );
  }
  if (record.regimes.length === 0) {
    out.push(
      find(
        'breach-notice/missing-regimes',
        'regimes',
        'no statutory regimes are declared, so no SLA clock can be verified',
        `Declare one or more regimes: ${SUPPORTED_BREACH_REGIMES.join(', ')}.`,
      ),
    );
  }
  if (record.dataCategories.length === 0) {
    out.push(
      find(
        'breach-notice/missing-data-categories',
        'dataCategories',
        'affected dataCategories list is empty',
        'Declare all affected data categories (e.g. pii, special_category, financial, payment_card).',
      ),
    );
  }
  if (!Number.isSafeInteger(record.approximateSubjectCount) || record.approximateSubjectCount < 1) {
    out.push(
      find(
        'breach-notice/invalid-subject-count',
        'approximateSubjectCount',
        'approximateSubjectCount must be a positive integer (>= 1)',
        'Record the estimated number of affected data subjects (>= 1).',
      ),
    );
  }
  if (record.dpoContact.trim().length < 5) {
    out.push(
      find(
        'breach-notice/missing-dpo-contact',
        'dpoContact',
        'DPO or privacy incident contact is missing',
        'Provide a valid DPO email, phone, or security contact URI (e.g. dpo@corp.example).',
      ),
    );
  }
  const validSteps = record.containmentSteps.filter((step) => step.trim().length >= 5);
  if (validSteps.length === 0) {
    out.push(
      find(
        'breach-notice/missing-containment',
        'containmentSteps',
        'containmentSteps must list at least one concrete containment or mitigation action',
        'Document completed or active containment steps (e.g. revoked compromised tokens, isolated host).',
      ),
    );
  }
  if (record.auditTimeline.length === 0) {
    out.push(
      find(
        'breach-notice/missing-audit-timeline',
        'auditTimeline',
        'cryptographic/audit timeline is empty',
        'Attach chronological incident timeline events with immutable audit log or sha256 digests.',
      ),
    );
    return;
  }
  let prevMs = -Infinity;
  for (const [i, item] of record.auditTimeline.entries()) {
    const at = `auditTimeline[${i}]`;
    const ms = parseIsoTimestampMs(item.atIso);
    if (ms === null) {
      out.push(
        find(
          'breach-notice/invalid-timestamp',
          `${at}.atIso`,
          `timeline timestamp "${item.atIso}" is not a valid ISO-8601 timestamp with timezone`,
          'Use ISO-8601 UTC format, e.g. 2026-01-15T10:00:00Z.',
        ),
      );
    } else if (ms < prevMs) {
      out.push(
        find(
          'breach-notice/timeline-order',
          `${at}.atIso`,
          'auditTimeline entry precedes the previous event',
          'Order auditTimeline entries chronologically from earliest to latest.',
        ),
      );
    } else {
      prevMs = ms;
    }
    if (item.event.trim().length < 3) {
      out.push(
        find('breach-notice/missing-audit-timeline', `${at}.event`, 'auditTimeline entry is missing event description', 'Describe what occurred.'),
      );
    }
    if (!DIGEST_RE.test(item.digest.trim()) || PLACEHOLDER_PROOF.test(item.digest.trim())) {
      out.push(
        find(
          'breach-notice/missing-timeline-digest',
          `${at}.digest`,
          `auditTimeline entry "${item.event}" is missing a valid cryptographic or immutable audit digest`,
          'Include a sha256:... digest or immutable audit log entry identifier (>= 8 chars).',
        ),
      );
    }
  }
}

/** Deterministic regulatory breach notification SLA, subject-notice, encryption-exemption, and dossier completeness gate. */
export function evaluateBreachNotice(record: BreachNoticeRecord, options: BreachEvaluationOptions = {}): Finding[] {
  const out: Finding[] = [];

  validateMandatoryFields(record, out);
  const encryptionExemptionValid = validateEncryptionExemption(record, out);

  const detectedMs = parseIsoTimestampMs(record.detectedAtIso);
  if (detectedMs === null) {
    out.push(
      find(
        'breach-notice/invalid-timestamp',
        'detectedAtIso',
        `detectedAtIso "${record.detectedAtIso}" is not a valid ISO-8601 timestamp with timezone`,
        'Use ISO-8601 UTC format, e.g. 2026-01-15T10:00:00Z.',
      ),
    );
  }

  const notifiedRaw = record.notifiedAtIso?.trim() ?? '';
  const isNotified = notifiedRaw !== '';
  const notifiedMs = isNotified ? parseIsoTimestampMs(notifiedRaw) : null;
  if (isNotified && notifiedMs === null) {
    out.push(
      find(
        'breach-notice/invalid-timestamp',
        'notifiedAtIso',
        `notifiedAtIso "${notifiedRaw}" is not a valid ISO-8601 timestamp with timezone`,
        'Use ISO-8601 UTC format, e.g. 2026-01-15T18:00:00Z.',
      ),
    );
  }

  const effectiveNowRaw = (options.nowIso ?? record.nowIso ?? '').trim();
  const nowMs = effectiveNowRaw === '' ? null : parseIsoTimestampMs(effectiveNowRaw);
  if (effectiveNowRaw !== '' && nowMs === null) {
    out.push(
      find(
        'breach-notice/invalid-timestamp',
        'nowIso',
        `nowIso "${effectiveNowRaw}" is not a valid ISO-8601 timestamp with timezone`,
        'Pass an ISO-8601 UTC clock value, e.g. 2026-01-18T12:00:00Z.',
      ),
    );
  }
  if (!isNotified && effectiveNowRaw === '') {
    out.push(
      find(
        'breach-notice/missing-clock',
        'nowIso',
        'incident is unnotified and no deterministic nowIso evaluation clock was provided',
        'Set nowIso on the record or pass --now <ISO-8601 UTC> so the SLA clock can be verified deterministically.',
      ),
    );
  }

  if (detectedMs !== null && notifiedMs !== null && notifiedMs < detectedMs) {
    out.push(
      find(
        'breach-notice/clock-anomaly',
        'notifiedAtIso',
        `notifiedAtIso (${notifiedRaw}) is earlier than detectedAtIso (${record.detectedAtIso})`,
        'Correct the incident timestamps so detection precedes notification.',
      ),
    );
  }
  if (detectedMs !== null && nowMs !== null && nowMs < detectedMs) {
    out.push(
      find(
        'breach-notice/clock-anomaly',
        'nowIso',
        `nowIso (${effectiveNowRaw}) is earlier than detectedAtIso (${record.detectedAtIso})`,
        'Provide an evaluation timestamp at or after detectedAtIso.',
      ),
    );
  }

  // Evaluate statutory regulator SLA clocks for every declared regime.
  const endMs = isNotified ? notifiedMs : nowMs;
  if (detectedMs !== null && endMs !== null && endMs >= detectedMs) {
    const elapsedHours = (endMs - detectedMs) / HOUR_MS;
    for (const regimeId of record.regimes) {
      const clock = BREACH_REGIME_CLOCKS[regimeId];
      if (elapsedHours > clock.authorityDeadlineHours) {
        const status = isNotified ? 'notified after' : 'still unnotified after';
        out.push(
          find(
            isNotified ? 'breach-notice/sla-breached' : 'breach-notice/unnotified-overdue',
            `regimes.${regimeId}`,
            `${regimeId} (${clock.statute}): ${status} ${elapsedHours.toFixed(2)}h, exceeding ${clock.authorityDeadlineHours}h statutory deadline`,
            'Escalate immediately to DPO/legal counsel, file regulator notification, and document delay justification.',
          ),
        );
      }
    }
  }

  // Evaluate data-subject notification duty for high-risk, special-category, or unencrypted PII breaches.
  const isHighRisk = record.riskLevel === 'high' || record.riskLevel === 'critical';
  const hasSpecialCategory = record.dataCategories.some((c) => SPECIAL_CATEGORIES.has(c));
  const isUnencryptedPii = !record.encryptedAtRest && record.dataCategories.length > 0;
  const requiresSubjectNotice = isHighRisk || hasSpecialCategory || isUnencryptedPii;

  const allRegimesAllowExemption =
    record.regimes.length > 0 && record.regimes.every((r) => BREACH_REGIME_CLOCKS[r].allowsEncryptionSubjectExemption);
  const subjectNoticeExempted = encryptionExemptionValid && allRegimesAllowExemption;

  if (requiresSubjectNotice && !subjectNoticeExempted) {
    const triggers: string[] = [];
    if (isHighRisk) triggers.push(`riskLevel=${record.riskLevel}`);
    if (hasSpecialCategory) triggers.push('special-category/sensitive data');
    if (isUnencryptedPii) triggers.push('unencrypted PII');

    if (!record.dataSubjectNoticeSent) {
      out.push(
        find(
          'breach-notice/missing-subject-notice',
          'dataSubjectNoticeSent',
          `data-subject notification is omitted for breach triggered by ${triggers.join(', ')}`,
          'Notify affected data subjects without undue delay and record dataSubjectNoticeSent=true with timestamp.',
        ),
      );
    } else if (record.dataSubjectNotifiedAtIso !== undefined && record.dataSubjectNotifiedAtIso.trim() !== '') {
      const subMs = parseIsoTimestampMs(record.dataSubjectNotifiedAtIso);
      if (subMs === null) {
        out.push(
          find(
            'breach-notice/invalid-timestamp',
            'dataSubjectNotifiedAtIso',
            `dataSubjectNotifiedAtIso "${record.dataSubjectNotifiedAtIso}" is not a valid ISO-8601 timestamp with timezone`,
            'Use ISO-8601 UTC format, e.g. 2026-01-16T09:00:00Z.',
          ),
        );
      } else if (detectedMs !== null && subMs < detectedMs) {
        out.push(
          find(
            'breach-notice/clock-anomaly',
            'dataSubjectNotifiedAtIso',
            `dataSubjectNotifiedAtIso (${record.dataSubjectNotifiedAtIso}) precedes detectedAtIso (${record.detectedAtIso})`,
            'Correct the data-subject notification timestamp.',
          ),
        );
      } else if (detectedMs !== null) {
        const subElapsedHours = (subMs - detectedMs) / HOUR_MS;
        for (const regimeId of record.regimes) {
          const clock = BREACH_REGIME_CLOCKS[regimeId];
          if (subElapsedHours > clock.subjectDeadlineHours) {
            const detail = `data subjects notified after ${subElapsedHours.toFixed(2)}h, exceeding ${clock.subjectDeadlineHours}h deadline`;
            out.push(
              find(
                'breach-notice/subject-sla-breached',
                `regimes.${regimeId}`,
                `${regimeId} (${clock.statute}): ${detail}`,
                'Review subject notification SLA breach and document remediation with DPO.',
              ),
            );
          }
        }
      }
    }
  }

  return out;
}
