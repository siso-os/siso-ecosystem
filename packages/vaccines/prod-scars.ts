// Universal non-streaming production scar vaccines distilled from wire-safety, SLO, promotion-receipt, and dead-man outages.
// Every vaccine carries a mandatory brokenFixture + fixedFixture pair verified by runVaccineSuite().
import type { ScarVaccine } from './vaccine.ts';

export interface ProdScarState {
  readonly acceptsSpareBitBase64UrlMac: boolean;
  readonly fullReplayLedgerStatus: number;
  readonly fullLedgerRejectsLiveReplay: boolean;
  readonly jsonRejectsNulBytes: boolean;
  readonly fieldErrorBagUsesNullProto: boolean;
  readonly csvNeutralizesUnicodeWhitespaceFormulas: boolean;
  readonly sloRefusesQuietWindow: boolean;
  readonly sloEvaluatesMultiWindowBurn: boolean;
  readonly receiptUsesExclusiveCreate: boolean;
  readonly receiptRejectsFutureDated: boolean;
  readonly receiptBindsDenominatorKeysSha256: boolean;
  readonly deadmanRejects2xxOkFalse: boolean;
  readonly deadmanHonorsRetryAfterAndDropsRemoved: boolean;
}

export const DEFAULT_HEALTHY_PROD_STATE: ProdScarState = {
  acceptsSpareBitBase64UrlMac: false,
  fullReplayLedgerStatus: 503,
  fullLedgerRejectsLiveReplay: true,
  jsonRejectsNulBytes: true,
  fieldErrorBagUsesNullProto: true,
  csvNeutralizesUnicodeWhitespaceFormulas: true,
  sloRefusesQuietWindow: true,
  sloEvaluatesMultiWindowBurn: true,
  receiptUsesExclusiveCreate: true,
  receiptRejectsFutureDated: true,
  receiptBindsDenominatorKeysSha256: true,
  deadmanRejects2xxOkFalse: true,
  deadmanHonorsRetryAfterAndDropsRemoved: true,
};

export const PROD_SCAR_VACCINES: readonly ScarVaccine<ProdScarState>[] = [
  {
    id: 'VAC-PROD-BASE64URL-CANONICAL',
    scarOrigin: 'PROD-SCAR-001',
    invariant: 'base64url MAC verifiers refuse non-canonical spare-bit respellings',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, acceptsSpareBitBase64UrlMac: true },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.acceptsSpareBitBase64UrlMac
      ? { ok: false, detail: 'verifier accepted non-canonical spare-bit base64url MAC spelling' }
      : { ok: true }),
  },
  {
    id: 'VAC-PROD-REPLAY-LEDGER-BOUNDED',
    scarOrigin: 'PROD-SCAR-002',
    invariant: 'bounded replay ledger fails closed with 503 when full while still rejecting live replays',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, fullReplayLedgerStatus: 200, fullLedgerRejectsLiveReplay: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => {
      if (s.fullReplayLedgerStatus !== 503) {
        return { ok: false, detail: `full replay ledger returned ${s.fullReplayLedgerStatus} instead of 503` };
      }
      if (!s.fullLedgerRejectsLiveReplay) {
        return { ok: false, detail: 'full replay ledger stopped rejecting live replays' };
      }
      return { ok: true };
    },
  },
  {
    id: 'VAC-PROD-JSON-NUL-REJECTED',
    scarOrigin: 'PROD-SCAR-003',
    invariant: 'untrusted JSON parser rejects NUL bytes (\\u0000) in keys and string values',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, jsonRejectsNulBytes: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.jsonRejectsNulBytes
      ? { ok: true }
      : { ok: false, detail: 'JSON boundary admitted NUL byte that truncates C-strings or triggers PG 22021' }),
  },
  {
    id: 'VAC-PROD-PROTO-SAFE-ERRORS',
    scarOrigin: 'PROD-SCAR-004',
    invariant: 'field-error bags use Object.create(null) so constructor/__proto__/toString never collide',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, fieldErrorBagUsesNullProto: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.fieldErrorBagUsesNullProto
      ? { ok: true }
      : { ok: false, detail: 'field-error bag inherits Object.prototype properties' }),
  },
  {
    id: 'VAC-PROD-CSV-UNICODE-WS-FORMULA',
    scarOrigin: 'PROD-SCAR-005',
    invariant: 'CSV exports neutralize formula triggers behind ASCII, NBSP, and Unicode whitespace spellings',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, csvNeutralizesUnicodeWhitespaceFormulas: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.csvNeutralizesUnicodeWhitespaceFormulas
      ? { ok: true }
      : { ok: false, detail: 'CSV formula prefix bypassed sanitization via leading Unicode/NBSP whitespace' }),
  },
  {
    id: 'VAC-PROD-SLO-QUIET-WINDOW-REFUSED',
    scarOrigin: 'PROD-SCAR-006',
    invariant: 'SLO evaluator refuses quiet windows below minimum request denominator instead of passing green',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, sloRefusesQuietWindow: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.sloRefusesQuietWindow
      ? { ok: true }
      : { ok: false, detail: 'SLO evaluator reported green on zero/quiet traffic window' }),
  },
  {
    id: 'VAC-PROD-SLO-MULTI-WINDOW-BURN',
    scarOrigin: 'PROD-SCAR-007',
    invariant: 'SLO alerting requires multi-window burn-rate agreement (1h/5m, 6h/30m, 72h/6h)',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, sloEvaluatesMultiWindowBurn: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.sloEvaluatesMultiWindowBurn
      ? { ok: true }
      : { ok: false, detail: 'SLO alerting lacked multi-window burn-rate gating' }),
  },
  {
    id: 'VAC-PROD-RECEIPT-EXCLUSIVE-CREATE',
    scarOrigin: 'PROD-SCAR-008',
    invariant: 'promotion receipts are written via exclusive create (O_CREAT|O_EXCL) and never overwritten',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, receiptUsesExclusiveCreate: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.receiptUsesExclusiveCreate
      ? { ok: true }
      : { ok: false, detail: 'promotion receipt writer could overwrite an existing receipt' }),
  },
  {
    id: 'VAC-PROD-RECEIPT-NO-FUTURE-DATE',
    scarOrigin: 'PROD-SCAR-009',
    invariant: 'promotion receipt verifier rejects future-dated timestamps outside clock-skew budget',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, receiptRejectsFutureDated: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.receiptRejectsFutureDated
      ? { ok: true }
      : { ok: false, detail: 'future-dated promotion receipt bypassed freshness check' }),
  },
  {
    id: 'VAC-PROD-RECEIPT-DENOMINATOR-BOUND',
    scarOrigin: 'PROD-SCAR-010',
    invariant: 'promotion receipt binds denominator keysSha256 so silently dropped checks cannot pass',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, receiptBindsDenominatorKeysSha256: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.receiptBindsDenominatorKeysSha256
      ? { ok: true }
      : { ok: false, detail: 'promotion receipt omitted denominator keysSha256 binding' }),
  },
  {
    id: 'VAC-PROD-DEADMAN-OK-FALSE-2XX',
    scarOrigin: 'PROD-SCAR-011',
    invariant: 'off-box dead-man delivery rejects HTTP 2xx responses carrying { ok: false }',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, deadmanRejects2xxOkFalse: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.deadmanRejects2xxOkFalse
      ? { ok: true }
      : { ok: false, detail: 'dead-man watcher treated HTTP 2xx { ok: false } as delivered' }),
  },
  {
    id: 'VAC-PROD-DEADMAN-RETRY-AFTER-HONORED',
    scarOrigin: 'PROD-SCAR-012',
    invariant: 'off-box dead-man delivery honors Retry-After and drops removed recipients before retry',
    brokenFixture: { ...DEFAULT_HEALTHY_PROD_STATE, deadmanHonorsRetryAfterAndDropsRemoved: false },
    fixedFixture: DEFAULT_HEALTHY_PROD_STATE,
    check: (s) => (s.deadmanHonorsRetryAfterAndDropsRemoved
      ? { ok: true }
      : { ok: false, detail: 'dead-man outbox ignored Retry-After or kept retrying removed recipients' }),
  },
];
