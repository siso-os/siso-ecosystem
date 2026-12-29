// Clean and planted-fault tests for regime-parameterized tax & e-invoicing gate (siso.tax-einvoice/1).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-finops.ts';
import {
  TAX_EINVOICE_SCHEMA,
  computeInvoiceFingerprint,
  evaluateTaxEinvoiceBatch,
  roundTaxMinor,
  validateTaxId,
} from './index.ts';
import type { EinvoiceProof, Finding, IssuedInvoiceSnapshot, TaxEinvoiceBatchInput, TaxInvoiceRecord } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();
const FRACTIONAL_MINOR = 1_999 / 100;
const HEX_DIGEST = 'a'.repeat(64);

type InvoiceOverrides = Partial<Omit<TaxInvoiceRecord, 'buyerTaxId' | 'einvoice'>> & {
  readonly buyerTaxId?: string | undefined;
  readonly einvoice?: EinvoiceProof | undefined;
};

const makeVnInvoice = (overrides: InvoiceOverrides = {}): TaxInvoiceRecord => {
  const { buyerTaxId, einvoice, ...rest } = overrides;
  const resolvedBuyer = 'buyerTaxId' in overrides ? buyerTaxId : '0309876543-001';
  const resolvedEinvoice =
    'einvoice' in overrides
      ? einvoice
      : {
          authorityCode: 'M1-26-00001-ABCDE',
          signedXmlHash: HEX_DIGEST,
          submissionReceiptId: 'GDT-RCPT-2026-0001',
          submittedAtIso: '2026-03-15T09:15:00Z',
        };
  return {
    id: 'INV-VN-001',
    kind: 'invoice',
    status: 'issued',
    series: '1C26TAA',
    number: 1,
    issuedDay: '2026-03-15',
    currency: 'VND',
    sellerTaxId: '0101234567',
    lines: [
      {
        lineId: 'L1',
        quantity: 2,
        unitPriceMinor: 500_000,
        netMinor: 1_000_000,
        taxRateBps: 800,
        taxMinor: 80_000,
        grossMinor: 1_080_000,
      },
    ],
    subtotalMinor: 1_000_000,
    taxTotalMinor: 80_000,
    grossTotalMinor: 1_080_000,
    ...rest,
    ...(resolvedBuyer === undefined ? {} : { buyerTaxId: resolvedBuyer }),
    ...(resolvedEinvoice === undefined ? {} : { einvoice: resolvedEinvoice }),
  };
};

const toSnapshot = (inv: TaxInvoiceRecord): IssuedInvoiceSnapshot => ({
  id: inv.id,
  kind: inv.kind,
  status: inv.status,
  series: inv.series,
  number: inv.number,
  issuedDay: inv.issuedDay,
  currency: inv.currency,
  sellerTaxId: inv.sellerTaxId,
  ...(inv.buyerTaxId === undefined ? {} : { buyerTaxId: inv.buyerTaxId }),
  subtotalMinor: inv.subtotalMinor,
  taxTotalMinor: inv.taxTotalMinor,
  grossTotalMinor: inv.grossTotalMinor,
  contentHash: computeInvoiceFingerprint(inv),
});

const CLEAN_VN_BATCH: TaxEinvoiceBatchInput = {
  policy: { regime: 'VN', allowedTaxRatesBps: [0, 500, 800, 1_000] },
  invoices: [makeVnInvoice()],
};

test('tax-einvoice: clean VN mandatory e-invoice batch passes with exact VND totals', () => {
  const report = evaluateTaxEinvoiceBatch(CLEAN_VN_BATCH);
  assert.equal(report.schema, TAX_EINVOICE_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.regime, 'VN');
  assert.equal(report.mandatoryEinvoice, true);
  assert.equal(report.checkedInvoices, 1);
  assert.equal(report.checkedCreditNotes, 0);
  assert.deepEqual(report.totalsByCurrency['VND'], {
    subtotalMinor: '1000000',
    taxMinor: '80000',
    grossMinor: '1080000',
  });
  assert.deepEqual(report.findings, []);
});

test('tax-einvoice: validates standard public tax-ID formats across VN, UK, EU, SG, and US', () => {
  assert.equal(validateTaxId('0101234567', 'VN'), true);
  assert.equal(validateTaxId('0101234567-001', 'VN'), true);
  assert.equal(validateTaxId('01012345', 'VN'), false);

  assert.equal(validateTaxId('GB123456789', 'UK'), true);
  assert.equal(validateTaxId('GB123456789012', 'UK'), true);
  assert.equal(validateTaxId('GBGD123', 'UK'), true);
  assert.equal(validateTaxId('UK123456789', 'UK'), false);

  assert.equal(validateTaxId('DE123456789', 'EU'), true);
  assert.equal(validateTaxId('NL123456789B01', 'EU'), true);
  assert.equal(validateTaxId('XX123456789', 'EU'), false);

  assert.equal(validateTaxId('201234567A', 'SG'), true);
  assert.equal(validateTaxId('M21234567A', 'SG'), true);
  assert.equal(validateTaxId('T08LL1234A', 'SG'), true);
  assert.equal(validateTaxId('BAD-SG', 'SG'), false);

  assert.equal(validateTaxId('12-3456789', 'US'), true);
  assert.equal(validateTaxId('123456789', 'US'), false);

  const badIds = evaluateTaxEinvoiceBatch({
    policy: { regime: 'UK', requireBuyerTaxId: true },
    invoices: [
      {
        ...makeVnInvoice({
          id: 'INV-UK-1',
          currency: 'GBP',
          sellerTaxId: 'UK-INVALID',
          buyerTaxId: 'NOT-EU-VAT',
          buyerRegime: 'EU',
        }),
      },
    ],
  });
  assert.equal(badIds.ok, false);
  assert.deepEqual(rules(badIds.findings), ['tax/invalid-buyer-tax-id', 'tax/invalid-seller-tax-id']);

  const missingBuyer = evaluateTaxEinvoiceBatch({
    policy: { regime: 'US', requireBuyerTaxId: true },
    invoices: [
      {
        ...makeVnInvoice({
          id: 'INV-US-1',
          currency: 'USD',
          sellerTaxId: '12-3456789',
          buyerTaxId: undefined,
        }),
      },
    ],
  });
  assert.deepEqual(rules(missingBuyer.findings), ['tax/missing-buyer-tax-id']);
});

test('tax-einvoice: roundTaxMinor uses exact half-even vs half-up integer math with zero float drift', () => {
  // 50% (5000 bps) of odd/even minor units exposes banker's rounding ties exactly.
  assert.equal(roundTaxMinor(1, 5_000, 'half-even'), 0n);
  assert.equal(roundTaxMinor(3, 5_000, 'half-even'), 2n);
  assert.equal(roundTaxMinor(5, 5_000, 'half-even'), 2n);
  assert.equal(roundTaxMinor(7, 5_000, 'half-even'), 4n);
  assert.equal(roundTaxMinor(1, 5_000, 'half-up'), 1n);
  assert.equal(roundTaxMinor(5, 5_000, 'half-up'), 3n);
  // Negative values for credit notes round symmetrically.
  assert.equal(roundTaxMinor(-3, 5_000, 'half-even'), -2n);
  assert.equal(roundTaxMinor(-1, 5_000, 'half-up'), -1n);

  // Planted rounding drift: 105 * 500 bps = 5.25 -> 5, but someone rounded up to 6.
  const driftReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'US', roundingMode: 'half-even' },
    invoices: [
      makeVnInvoice({
        id: 'INV-DRIFT',
        currency: 'USD',
        sellerTaxId: '12-3456789',
        buyerTaxId: undefined,
        lines: [
          {
            lineId: 'L1',
            quantity: 1,
            unitPriceMinor: 105,
            netMinor: 105,
            taxRateBps: 500,
            taxMinor: 6,
            grossMinor: 111,
          },
        ],
        subtotalMinor: 105,
        taxTotalMinor: 6,
        grossTotalMinor: 111,
      }),
    ],
  });
  assert.equal(driftReport.ok, false);
  assert.deepEqual(rules(driftReport.findings), ['tax/line-tax-mismatch']);

  // Planted floating-point minor unit & fractional rate.
  const floatReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'US' },
    invoices: [
      makeVnInvoice({
        id: 'INV-FLOAT',
        currency: 'USD',
        sellerTaxId: '12-3456789',
        buyerTaxId: undefined,
        lines: [
          {
            lineId: 'L1',
            quantity: 1,
            unitPriceMinor: FRACTIONAL_MINOR,
            netMinor: FRACTIONAL_MINOR,
            taxRateBps: 85 / 10,
            taxMinor: 1,
            grossMinor: 21,
          },
        ],
        subtotalMinor: 20,
        taxTotalMinor: 1,
        grossTotalMinor: 21,
      }),
    ],
  });
  assert.equal(floatReport.ok, false);
  assert.deepEqual(rules(floatReport.findings), ['money/not-whole-minor-units', 'tax/bad-tax-rate']);
});

test('tax-einvoice: catches line net/gross and invoice subtotal/tax/gross arithmetic mismatches', () => {
  const bad = evaluateTaxEinvoiceBatch({
    policy: { regime: 'UK' },
    invoices: [
      makeVnInvoice({
        id: 'INV-ARITH',
        currency: 'GBP',
        sellerTaxId: 'GB123456789',
        buyerTaxId: undefined,
        lines: [
          {
            lineId: 'L1',
            quantity: 3,
            unitPriceMinor: 1_000,
            discountMinor: 200,
            netMinor: 2_900, // expected 2800
            taxRateBps: 2_000,
            taxMinor: 580,
            grossMinor: 3_500, // expected 3480
          },
        ],
        subtotalMinor: 2_800, // mismatch vs line net 2900
        taxTotalMinor: 500, // mismatch vs line tax 580
        grossTotalMinor: 3_400, // mismatch vs 2800 + 500 = 3300
      }),
    ],
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(rules(bad.findings), [
    'tax/gross-mismatch',
    'tax/line-gross-mismatch',
    'tax/line-net-mismatch',
    'tax/subtotal-mismatch',
    'tax/tax-total-mismatch',
  ]);
});

test('tax-einvoice: supports invoice-level tax rounding across rate buckets', () => {
  // Two lines of 1 minor unit at 5000 bps (50%): line-level half-even gives 0 + 0 = 0, invoice-level gives round(2 * 50%) = 1.
  const invoiceLevel = evaluateTaxEinvoiceBatch({
    policy: { regime: 'EU', roundingLevel: 'invoice', roundingMode: 'half-even' },
    invoices: [
      makeVnInvoice({
        id: 'INV-EU-BUCKET',
        currency: 'EUR',
        sellerTaxId: 'DE123456789',
        buyerTaxId: 'FR12345678901',
        lines: [
          { lineId: 'L1', quantity: 1, unitPriceMinor: 1, netMinor: 1, taxRateBps: 5_000, taxMinor: 0, grossMinor: 1 },
          { lineId: 'L2', quantity: 1, unitPriceMinor: 1, netMinor: 1, taxRateBps: 5_000, taxMinor: 0, grossMinor: 1 },
        ],
        subtotalMinor: 2,
        taxTotalMinor: 1,
        grossTotalMinor: 3,
      }),
    ],
  });
  assert.equal(invoiceLevel.ok, true);
  assert.deepEqual(invoiceLevel.findings, []);
});

test('tax-einvoice: catches sequential numbering gaps, duplicate numbers, and duplicate document ids', () => {
  const gapReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN', seriesAfter: { '1C26TAA': 10 } },
    invoices: [
      makeVnInvoice({ id: 'INV-11', number: 11 }),
      makeVnInvoice({ id: 'INV-13', number: 13 }),
    ],
  });
  assert.equal(gapReport.ok, false);
  assert.deepEqual(rules(gapReport.findings), ['invoice/gap']);

  const dupReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN' },
    invoices: [
      makeVnInvoice({ id: 'INV-DUP', number: 1 }),
      makeVnInvoice({ id: 'INV-DUP', number: 1 }),
    ],
  });
  assert.equal(dupReport.ok, false);
  assert.deepEqual(rules(dupReport.findings), ['invoice/number-reused', 'tax/duplicate-invoice-id']);
});

test('tax-einvoice: forbids in-place mutation, deletion, and unlinked voiding of previously issued invoices', () => {
  const original = makeVnInvoice({ id: 'INV-1', number: 1 });
  const originalSnap = toSnapshot(original);

  // Planted in-place mutation of subtotal/tax/gross on an already-issued invoice.
  const mutated = makeVnInvoice({
    id: 'INV-1',
    number: 1,
    lines: [
      {
        lineId: 'L1',
        quantity: 1,
        unitPriceMinor: 500_000,
        netMinor: 500_000,
        taxRateBps: 800,
        taxMinor: 40_000,
        grossMinor: 540_000,
      },
    ],
    subtotalMinor: 500_000,
    taxTotalMinor: 40_000,
    grossTotalMinor: 540_000,
  });
  const mutatedReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN' },
    invoices: [mutated],
    priorIssued: [originalSnap],
  });
  assert.equal(mutatedReport.ok, false);
  assert.deepEqual(rules(mutatedReport.findings), ['tax/issued-invoice-mutated']);

  // Planted deletion of a tail issued invoice (sequence alone would not catch tail deletion).
  const second = makeVnInvoice({ id: 'INV-2', number: 2 });
  const secondSnap: IssuedInvoiceSnapshot = { ...originalSnap, id: 'INV-2', number: 2, contentHash: computeInvoiceFingerprint(second) };
  const deletedReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN' },
    invoices: [original],
    priorIssued: [originalSnap, secondSnap],
  });
  assert.equal(deletedReport.ok, false);
  assert.deepEqual(rules(deletedReport.findings), ['tax/issued-invoice-deleted']);

  // Planted voiding of an issued invoice without a linked credit note.
  const voidedReport = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN' },
    invoices: [{ ...original, status: 'voided' }],
    priorIssued: [originalSnap],
  });
  assert.equal(voidedReport.ok, false);
  assert.deepEqual(rules(voidedReport.findings), ['tax/void-without-credit-note']);
});

test('tax-einvoice: allows linked credit note and catches orphan, invalid target, mismatch, and over-crediting', () => {
  const original = makeVnInvoice({ id: 'INV-100', number: 1 });
  const priorSnap = toSnapshot(original);

  // Valid partial credit note in a separate credit-note series referencing prior-period invoice.
  const validCreditNote = makeVnInvoice({
    id: 'CN-100',
    kind: 'credit_note',
    series: 'CN26TAA',
    number: 1,
    creditNoteOf: 'INV-100',
    lines: [
      {
        lineId: 'L1',
        quantity: 1,
        unitPriceMinor: -500_000,
        netMinor: -500_000,
        taxRateBps: 800,
        taxMinor: -40_000,
        grossMinor: -540_000,
      },
    ],
    subtotalMinor: -500_000,
    taxTotalMinor: -40_000,
    grossTotalMinor: -540_000,
  });

  const cleanCredit = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN', seriesAfter: { '1C26TAA': 1 } },
    invoices: [validCreditNote],
    priorIssued: [priorSnap],
  });
  assert.equal(cleanCredit.ok, true);
  assert.equal(cleanCredit.checkedCreditNotes, 1);

  // Orphan credit note referencing missing invoice.
  const orphan = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN' },
    invoices: [{ ...validCreditNote, creditNoteOf: 'INV-UNKNOWN' }],
  });
  assert.deepEqual(rules(orphan.findings), ['tax/orphan-credit-note']);

  // Over-crediting original invoice across two credit notes.
  const overCredit = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN', seriesAfter: { '1C26TAA': 1 } },
    invoices: [
      validCreditNote,
      { ...validCreditNote, id: 'CN-101', number: 2 },
      { ...validCreditNote, id: 'CN-102', number: 3 },
    ],
    priorIssued: [priorSnap],
  });
  assert.equal(overCredit.ok, false);
  assert.deepEqual(rules(overCredit.findings), ['tax/credit-note-exceeds-original']);

  // Credit note targeting another credit note.
  const targetCn = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN', seriesAfter: { '1C26TAA': 1 } },
    invoices: [validCreditNote, { ...validCreditNote, id: 'CN-102', number: 2, creditNoteOf: 'CN-100' }],
    priorIssued: [priorSnap],
  });
  assert.deepEqual(rules(targetCn.findings), ['tax/credit-note-target-invalid']);
});

test('tax-einvoice: enforces mandatory e-invoice authority code, signed XML, and submission receipt', () => {
  const missingProof = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN' },
    invoices: [makeVnInvoice({ einvoice: undefined })],
  });
  assert.equal(missingProof.ok, false);
  assert.deepEqual(rules(missingProof.findings), [
    'tax/missing-authority-code',
    'tax/missing-signed-xml',
    'tax/missing-submission-receipt',
  ]);

  // Opt-in mandatory e-invoice for EU (e.g. Peppol / SDI / KSeF) enforces the same proof gate.
  const euMissingXml = evaluateTaxEinvoiceBatch({
    policy: { regime: 'EU', mandatoryEinvoice: true },
    invoices: [
      makeVnInvoice({
        id: 'INV-EU-1',
        currency: 'EUR',
        sellerTaxId: 'IT12345678901',
        buyerTaxId: 'DE123456789',
        einvoice: {
          authorityCode: 'SDI-999111',
          signedXmlHash: 'not-valid-xml-or-hash',
          submissionReceiptId: 'SDI-ACK-001',
        },
      }),
    ],
  });
  assert.equal(euMissingXml.ok, false);
  assert.deepEqual(rules(euMissingXml.findings), ['tax/missing-signed-xml']);

  // Non-mandatory regime (SG) passes without einvoice envelope.
  const sgClean = evaluateTaxEinvoiceBatch({
    policy: { regime: 'SG' },
    invoices: [
      makeVnInvoice({
        id: 'INV-SG-1',
        currency: 'SGD',
        sellerTaxId: '201234567A',
        buyerTaxId: 'M21234567A',
        einvoice: undefined,
      }),
    ],
  });
  assert.equal(sgClean.ok, true);
});

test('tax-einvoice: catches disallowed statutory tax rates and bad custom tax-ID regex fail-closed', () => {
  const badRate = evaluateTaxEinvoiceBatch({
    policy: { regime: 'VN', allowedTaxRatesBps: [0, 500, 1_000] },
    invoices: [makeVnInvoice()],
  });
  assert.deepEqual(rules(badRate.findings), ['tax/disallowed-tax-rate']);

  const badRegex = evaluateTaxEinvoiceBatch({
    policy: { regime: 'US', customTaxIdPattern: '[unclosed' },
    invoices: [
      makeVnInvoice({
        currency: 'USD',
        sellerTaxId: '12-3456789',
        buyerTaxId: undefined,
        einvoice: undefined,
      }),
    ],
  });
  assert.deepEqual(rules(badRegex.findings), ['tax/bad-policy']);
});

test('finops CLI tax: exits 0 when clean, 1 on planted fault with siso.tax-einvoice/1 JSON, and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-finops-tax-'));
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
    const save = (name: string, value: unknown): string => {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify(value));
      return p;
    };

    const cleanPath = save('clean-tax.json', { schema: TAX_EINVOICE_SCHEMA, ...CLEAN_VN_BATCH });
    const [okCode, okOut] = run('tax', '--config', cleanPath);
    assert.equal(okCode, 0);
    assert.match(okOut, /tax: clean, VN, 1 invoices, 0 credit notes/);

    const [okJsonCode, okJsonOut] = run('tax', '--config', cleanPath, '--json');
    assert.equal(okJsonCode, 0);
    const parsedOk = parseStrictJson(okJsonOut);
    assert.equal(parsedOk.ok, true);
    if (parsedOk.ok && isRecord(parsedOk.value)) {
      assert.equal(parsedOk.value['schema'], TAX_EINVOICE_SCHEMA);
      assert.equal(parsedOk.value['ok'], true);
    }

    const badPath = save('bad-tax.json', {
      schema: TAX_EINVOICE_SCHEMA,
      policy: { regime: 'VN' },
      invoices: [makeVnInvoice({ sellerTaxId: 'INVALID', einvoice: undefined })],
    });
    const [failCode, failOut] = run('tax', '--config', badPath, '--json');
    assert.equal(failCode, 1);
    const parsedFail = parseStrictJson(failOut);
    assert.equal(parsedFail.ok, true);
    if (parsedFail.ok && isRecord(parsedFail.value)) {
      assert.equal(parsedFail.value['schema'], TAX_EINVOICE_SCHEMA);
      assert.equal(parsedFail.value['ok'], false);
      assert.ok(Array.isArray(parsedFail.value['findings']) && parsedFail.value['findings'].length >= 4);
    }

    assert.equal(run('tax')[0], 2);
    assert.equal(run('tax', '--config', join(dir, 'missing.json'))[0], 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
