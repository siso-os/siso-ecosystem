// Regime-parameterized e-invoicing and indirect-tax invariant verifier (siso.tax-einvoice/1).
// Exact integer minor-unit arithmetic (zero floats), statutory tax rounding, sequential numbering,
// public tax-ID formats, issued-invoice immutability with credit-note linkage, and e-invoice proof gates.
import { isoDay, sha256 } from '../contract/contract.api.ts';
import { checkInvoiceSequence } from './bank-reconcile.ts';
import { checkMoney, finding } from './finding.ts';
import type { Finding } from './finding.ts';

export const TAX_EINVOICE_SCHEMA = 'siso.tax-einvoice/1';

export type TaxRegimeCode = 'VN' | 'UK' | 'EU' | 'SG' | 'US';
export type TaxRoundingMode = 'half-even' | 'half-up';
export type TaxRoundingLevel = 'line' | 'invoice';
export type TaxDocumentKind = 'invoice' | 'credit_note';
export type TaxDocumentStatus = 'issued' | 'cancelled' | 'voided';

export interface TaxRegimeSpec {
  readonly code: TaxRegimeCode;
  readonly defaultCurrency: string;
  readonly taxIdRegex: RegExp;
  readonly taxIdExample: string;
  readonly mandatoryEinvoice: boolean;
  readonly defaultRoundingMode: TaxRoundingMode;
}

const EU_PREFIX = 'AT|BE|BG|CY|CZ|DE|DK|EE|EL|ES|FI|FR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK';

export const TAX_REGIME_SPECS: Readonly<Record<TaxRegimeCode, TaxRegimeSpec>> = {
  VN: {
    code: 'VN',
    defaultCurrency: 'VND',
    taxIdRegex: /^\d{10}(?:-\d{3})?$/,
    taxIdExample: '0101234567 or 0101234567-001',
    mandatoryEinvoice: true,
    defaultRoundingMode: 'half-even',
  },
  UK: {
    code: 'UK',
    defaultCurrency: 'GBP',
    taxIdRegex: /^GB(?:\d{9}|\d{12}|GD\d{3}|HA\d{3})$/,
    taxIdExample: 'GB123456789',
    mandatoryEinvoice: false,
    defaultRoundingMode: 'half-even',
  },
  EU: {
    code: 'EU',
    defaultCurrency: 'EUR',
    taxIdRegex: new RegExp(`^(?:${EU_PREFIX})[A-Z0-9]{2,12}$`),
    taxIdExample: 'DE123456789 or NL123456789B01',
    mandatoryEinvoice: false,
    defaultRoundingMode: 'half-even',
  },
  SG: {
    code: 'SG',
    defaultCurrency: 'SGD',
    taxIdRegex: /^(?:\d{8}[A-Z]|\d{9}[A-Z]|[TSR]\d{2}[A-Z0-9]{2}\d{4}[A-Z]|M[29]\d{7}[A-Z])$/,
    taxIdExample: '201234567A or M21234567A',
    mandatoryEinvoice: false,
    defaultRoundingMode: 'half-even',
  },
  US: {
    code: 'US',
    defaultCurrency: 'USD',
    taxIdRegex: /^\d{2}-\d{7}$/,
    taxIdExample: '12-3456789',
    mandatoryEinvoice: false,
    defaultRoundingMode: 'half-even',
  },
};

export interface TaxInvoiceLine {
  readonly lineId: string;
  readonly quantity: number;
  readonly unitPriceMinor: number;
  readonly discountMinor?: number;
  readonly netMinor: number;
  readonly taxRateBps: number;
  readonly taxMinor: number;
  readonly grossMinor: number;
  readonly currency?: string;
}

export interface EinvoiceProof {
  readonly authorityCode: string;
  readonly signedXmlHash: string;
  readonly submissionReceiptId: string;
  readonly submittedAtIso?: string;
}

export interface IssuedInvoiceSnapshot {
  readonly id: string;
  readonly kind: TaxDocumentKind;
  readonly status: TaxDocumentStatus;
  readonly series: string;
  readonly number: number;
  readonly issuedDay: string;
  readonly currency: string;
  readonly sellerTaxId: string;
  readonly buyerTaxId?: string;
  readonly subtotalMinor: number;
  readonly taxTotalMinor: number;
  readonly grossTotalMinor: number;
  readonly contentHash?: string;
}

export interface TaxInvoiceRecord extends IssuedInvoiceSnapshot {
  readonly buyerRegime?: TaxRegimeCode;
  readonly regime?: TaxRegimeCode;
  readonly lines: readonly TaxInvoiceLine[];
  readonly creditNoteOf?: string;
  readonly einvoice?: EinvoiceProof;
}

export interface TaxEinvoicePolicy {
  readonly regime: TaxRegimeCode;
  readonly roundingMode?: TaxRoundingMode;
  readonly roundingLevel?: TaxRoundingLevel;
  readonly mandatoryEinvoice?: boolean;
  readonly requireBuyerTaxId?: boolean;
  readonly allowedTaxRatesBps?: readonly number[];
  readonly seriesAfter?: Readonly<Record<string, number>>;
  readonly customTaxIdPattern?: string;
}

export interface TaxEinvoiceBatchInput {
  readonly policy: TaxEinvoicePolicy;
  readonly invoices: readonly TaxInvoiceRecord[];
  readonly priorIssued?: readonly IssuedInvoiceSnapshot[];
}

export interface TaxCurrencyTotals {
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly grossMinor: string;
}

export interface TaxEinvoiceReport {
  readonly schema: typeof TAX_EINVOICE_SCHEMA;
  readonly ok: boolean;
  readonly regime: TaxRegimeCode;
  readonly mandatoryEinvoice: boolean;
  readonly roundingMode: TaxRoundingMode;
  readonly checkedInvoices: number;
  readonly checkedCreditNotes: number;
  readonly totalsByCurrency: Readonly<Record<string, TaxCurrencyTotals>>;
  readonly findings: readonly Finding[];
}

const BPS_SCALE = 10_000n;
const SIGNED_XML_RE = /^(?:[0-9a-fA-F]{32,128}|<[\s\S]*Signature[\s\S]*>)$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** Exact integer tax rounding for `netMinor * rateBps / 10000` with zero floating-point arithmetic. */
export function roundTaxMinor(netMinor: number | bigint, rateBps: number, mode: TaxRoundingMode = 'half-even'): bigint {
  if (!Number.isSafeInteger(rateBps) || rateBps < 0 || rateBps > 10_000) {
    throw new RangeError(`taxRateBps must be a safe integer in 0..10000, got ${rateBps}`);
  }
  const net = typeof netMinor === 'bigint' ? netMinor : BigInt(netMinor);
  const numerator = net * BigInt(rateBps);
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const whole = absNum / BPS_SCALE;
  const remainder = absNum % BPS_SCALE;
  const twice = remainder * 2n;
  const roundUp =
    mode === 'half-up' ? twice >= BPS_SCALE : twice > BPS_SCALE || (twice === BPS_SCALE && whole % 2n === 1n);
  const result = whole + (roundUp ? 1n : 0n);
  return negative ? -result : result;
}

/** Validates a tax identifier against a standard public regime regex or an optional custom pattern. */
export function validateTaxId(taxId: string, regime: TaxRegimeCode, customPattern?: RegExp): boolean {
  if (typeof taxId !== 'string' || taxId.length === 0) return false;
  const pattern = customPattern ?? TAX_REGIME_SPECS[regime].taxIdRegex;
  return pattern.test(taxId);
}

/** Deterministic canonical SHA-256 fingerprint for an issued invoice's immutable fields. */
export function computeInvoiceFingerprint(
  inv: Pick<
    IssuedInvoiceSnapshot,
    | 'id'
    | 'kind'
    | 'series'
    | 'number'
    | 'issuedDay'
    | 'currency'
    | 'sellerTaxId'
    | 'buyerTaxId'
    | 'subtotalMinor'
    | 'taxTotalMinor'
    | 'grossTotalMinor'
  >,
): string {
  const payload = [
    inv.id,
    inv.kind,
    inv.series,
    String(inv.number),
    inv.issuedDay,
    inv.currency,
    inv.sellerTaxId,
    inv.buyerTaxId ?? '',
    String(inv.subtotalMinor),
    String(inv.taxTotalMinor),
    String(inv.grossTotalMinor),
  ].join('|');
  return sha256(payload);
}

const isSafeWhole = (v: number): boolean => typeof v === 'number' && Number.isSafeInteger(v);

function compileCustomPattern(source: string | undefined, out: Finding[]): RegExp | undefined {
  if (source === undefined) return undefined;
  try {
    return new RegExp(source);
  } catch {
    out.push(
      finding(
        'tax/bad-policy',
        'policy.customTaxIdPattern',
        `invalid regex pattern: ${source}`,
        'Provide a valid JavaScript regular expression for customTaxIdPattern.',
      ),
    );
    return undefined;
  }
}

function checkEinvoiceProof(inv: TaxInvoiceRecord, at: string, out: Finding[]): void {
  const proof = inv.einvoice;
  if (proof === undefined || typeof proof.authorityCode !== 'string' || proof.authorityCode.trim().length === 0) {
    out.push(
      finding(
        'tax/missing-authority-code',
        `${at}.einvoice.authorityCode`,
        `invoice ${inv.id} lacks a mandatory tax authority approval code`,
        'Submit the invoice to the tax authority and store the returned authorityCode.',
      ),
    );
  }
  if (
    proof === undefined ||
    typeof proof.signedXmlHash !== 'string' ||
    !SIGNED_XML_RE.test(proof.signedXmlHash.trim())
  ) {
    out.push(
      finding(
        'tax/missing-signed-xml',
        `${at}.einvoice.signedXmlHash`,
        `invoice ${inv.id} lacks a valid signed XML payload or digest`,
        'Sign the e-invoice XML with the fiscal certificate and store the signed XML or its hex digest.',
      ),
    );
  }
  if (
    proof === undefined ||
    typeof proof.submissionReceiptId !== 'string' ||
    proof.submissionReceiptId.trim().length === 0
  ) {
    out.push(
      finding(
        'tax/missing-submission-receipt',
        `${at}.einvoice.submissionReceiptId`,
        `invoice ${inv.id} lacks a mandatory e-invoice submission receipt id`,
        'Persist the tax gateway submissionReceiptId before marking the document issued.',
      ),
    );
  }
  if (proof?.submittedAtIso !== undefined && !ISO_TS_RE.test(proof.submittedAtIso)) {
    out.push(
      finding(
        'tax/bad-submission-time',
        `${at}.einvoice.submittedAtIso`,
        `submittedAtIso "${proof.submittedAtIso}" is not a valid ISO-8601 timestamp`,
        'Record submission time in ISO-8601 UTC format, such as 2026-03-15T09:00:00Z.',
      ),
    );
  }
}

function checkInvoiceLines(
  inv: TaxInvoiceRecord,
  at: string,
  roundingMode: TaxRoundingMode,
  roundingLevel: TaxRoundingLevel,
  allowedRates: ReadonlySet<number> | null,
  out: Finding[],
): void {
  if (inv.lines.length === 0) {
    out.push(
      finding('tax/empty-lines', `${at}.lines`, `document ${inv.id} has no line items`, 'Include at least one line item.'),
    );
    return;
  }

  let linesBad = false;
  let sumNet = 0n;
  let sumTax = 0n;
  const netByRate = new Map<number, bigint>();
  const seenLineIds = new Set<string>();

  for (const [j, line] of inv.lines.entries()) {
    const lineAt = `${at}.lines[${j}]`;
    const lineCur = line.currency ?? inv.currency;
    if (line.lineId.trim().length === 0) {
      out.push(finding('tax/missing-line-id', `${lineAt}.lineId`, 'line item has no lineId', 'Assign a unique lineId.'));
    } else if (seenLineIds.has(line.lineId)) {
      out.push(
        finding('tax/duplicate-line-id', `${lineAt}.lineId`, `duplicate lineId ${line.lineId}`, 'Keep lineIds unique per document.'),
      );
    } else {
      seenLineIds.add(line.lineId);
    }

    if (line.currency !== undefined && line.currency !== inv.currency) {
      linesBad = true;
      out.push(
        finding(
          'tax/line-currency-mismatch',
          `${lineAt}.currency`,
          `line currency ${line.currency} does not match invoice currency ${inv.currency}`,
          'Keep every line in the invoice currency.',
        ),
      );
    }

    const moneyProblems = [
      ...checkMoney({ amountMinor: line.unitPriceMinor, currency: lineCur }, `${lineAt}.unitPriceMinor`),
      ...checkMoney({ amountMinor: line.netMinor, currency: lineCur }, `${lineAt}.netMinor`),
      ...checkMoney({ amountMinor: line.taxMinor, currency: lineCur }, `${lineAt}.taxMinor`),
      ...checkMoney({ amountMinor: line.grossMinor, currency: lineCur }, `${lineAt}.grossMinor`),
      ...(line.discountMinor === undefined
        ? []
        : checkMoney({ amountMinor: line.discountMinor, currency: lineCur }, `${lineAt}.discountMinor`)),
    ];
    if (moneyProblems.length > 0) {
      linesBad = true;
      out.push(...moneyProblems);
    }

    if (!isSafeWhole(line.quantity) || line.quantity === 0) {
      linesBad = true;
      out.push(
        finding(
          'tax/bad-quantity',
          `${lineAt}.quantity`,
          `quantity ${String(line.quantity)} is not a non-zero safe integer`,
          'Store quantity as a non-zero whole integer.',
        ),
      );
    }

    if (!isSafeWhole(line.taxRateBps) || line.taxRateBps < 0 || line.taxRateBps > 10_000) {
      linesBad = true;
      out.push(
        finding(
          'tax/bad-tax-rate',
          `${lineAt}.taxRateBps`,
          `taxRateBps ${String(line.taxRateBps)} must be a whole integer in 0..10000`,
          'Store tax rates in integer basis points: 1000 for 10%, 800 for 8%.',
        ),
      );
    } else if (allowedRates !== null && !allowedRates.has(line.taxRateBps)) {
      out.push(
        finding(
          'tax/disallowed-tax-rate',
          `${lineAt}.taxRateBps`,
          `tax rate ${line.taxRateBps} bps is not in the regime allowlist`,
          'Use an allowed statutory tax rate in basis points.',
        ),
      );
    }

    if (moneyProblems.length > 0 || !isSafeWhole(line.quantity) || !isSafeWhole(line.taxRateBps)) continue;
    if (line.taxRateBps < 0 || line.taxRateBps > 10_000) continue;

    if (inv.kind === 'invoice' && (line.quantity < 0 || line.unitPriceMinor < 0 || line.netMinor < 0)) {
      out.push(
        finding(
          'tax/negative-invoice-line',
          lineAt,
          'standard invoice line contains negative quantity, unit price, or net amount',
          'Issue a linked credit_note for reductions instead of negative invoice lines.',
        ),
      );
    }
    if (inv.kind === 'credit_note' && line.netMinor > 0) {
      out.push(
        finding(
          'tax/positive-credit-note-line',
          lineAt,
          'credit note line has a positive netMinor amount',
          'Record credit note amounts as negative minor units reducing the original invoice.',
        ),
      );
    }

    const discount = BigInt(line.discountMinor ?? 0);
    const expectedNet = BigInt(line.quantity) * BigInt(line.unitPriceMinor) - discount;
    if (expectedNet !== BigInt(line.netMinor)) {
      out.push(
        finding(
          'tax/line-net-mismatch',
          `${lineAt}.netMinor`,
          `expected net ${expectedNet}, got ${line.netMinor}`,
          'Compute netMinor with exact integer math: quantity * unitPriceMinor - discountMinor.',
        ),
      );
    }

    if (roundingLevel === 'line') {
      const expectedTax = roundTaxMinor(line.netMinor, line.taxRateBps, roundingMode);
      if (expectedTax !== BigInt(line.taxMinor)) {
        out.push(
          finding(
            'tax/line-tax-mismatch',
            `${lineAt}.taxMinor`,
            `expected ${roundingMode} tax ${expectedTax}, got ${line.taxMinor}`,
            'Compute tax with exact integer rounding (netMinor * taxRateBps / 10000), never floats.',
          ),
        );
      }
      const expectedGross = BigInt(line.netMinor) + BigInt(line.taxMinor);
      if (expectedGross !== BigInt(line.grossMinor)) {
        out.push(
          finding(
            'tax/line-gross-mismatch',
            `${lineAt}.grossMinor`,
            `expected gross ${expectedGross}, got ${line.grossMinor}`,
            'Set grossMinor = netMinor + taxMinor in whole minor units.',
          ),
        );
      }
    }

    sumNet += BigInt(line.netMinor);
    sumTax += BigInt(line.taxMinor);
    netByRate.set(line.taxRateBps, (netByRate.get(line.taxRateBps) ?? 0n) + BigInt(line.netMinor));
  }

  const headerMoney = [
    ...checkMoney({ amountMinor: inv.subtotalMinor, currency: inv.currency }, `${at}.subtotalMinor`),
    ...checkMoney({ amountMinor: inv.taxTotalMinor, currency: inv.currency }, `${at}.taxTotalMinor`),
    ...checkMoney({ amountMinor: inv.grossTotalMinor, currency: inv.currency }, `${at}.grossTotalMinor`),
  ];
  out.push(...headerMoney);
  if (linesBad || headerMoney.length > 0) return;

  if (sumNet !== BigInt(inv.subtotalMinor)) {
    out.push(
      finding(
        'tax/subtotal-mismatch',
        `${at}.subtotalMinor`,
        `sum of line netMinor (${sumNet}) does not equal subtotalMinor (${inv.subtotalMinor})`,
        'Recompute subtotalMinor as the exact integer sum of line netMinor values.',
      ),
    );
  }

  let expectedTaxTotal = sumTax;
  if (roundingLevel === 'invoice') {
    expectedTaxTotal = 0n;
    for (const [rateBps, bucketNet] of netByRate) {
      expectedTaxTotal += roundTaxMinor(bucketNet, rateBps, roundingMode);
    }
  }
  if (expectedTaxTotal !== BigInt(inv.taxTotalMinor)) {
    out.push(
      finding(
        'tax/tax-total-mismatch',
        `${at}.taxTotalMinor`,
        `expected invoice taxTotalMinor ${expectedTaxTotal}, got ${inv.taxTotalMinor}`,
        'Recompute taxTotalMinor using exact integer tax rounding.',
      ),
    );
  }

  const expectedGrossTotal = BigInt(inv.subtotalMinor) + BigInt(inv.taxTotalMinor);
  if (expectedGrossTotal !== BigInt(inv.grossTotalMinor)) {
    out.push(
      finding(
        'tax/gross-mismatch',
        `${at}.grossTotalMinor`,
        `subtotalMinor + taxTotalMinor (${expectedGrossTotal}) does not equal grossTotalMinor (${inv.grossTotalMinor})`,
        'Set grossTotalMinor = subtotalMinor + taxTotalMinor.',
      ),
    );
  }
}

function checkImmutabilityAndCredits(
  invoices: readonly TaxInvoiceRecord[],
  priorIssued: readonly IssuedInvoiceSnapshot[],
  seriesAfter: Readonly<Record<string, number>>,
  out: Finding[],
): void {
  const currentById = new Map<string, { readonly inv: TaxInvoiceRecord; readonly at: string }>();
  for (const [i, inv] of invoices.entries()) {
    if (!currentById.has(inv.id)) currentById.set(inv.id, { inv, at: `invoices[${i}]` });
  }

  const creditsByTarget = new Map<string, { readonly inv: TaxInvoiceRecord; readonly at: string }[]>();
  for (const [i, inv] of invoices.entries()) {
    if (inv.kind !== 'credit_note') continue;
    const at = `invoices[${i}]`;
    const targetId = inv.creditNoteOf;
    if (targetId === undefined || targetId.trim().length === 0) {
      out.push(
        finding(
          'tax/orphan-credit-note',
          `${at}.creditNoteOf`,
          `credit note ${inv.id} does not reference an original invoice id`,
          'Set creditNoteOf to the original issued invoice id.',
        ),
      );
      continue;
    }
    const list = creditsByTarget.get(targetId) ?? [];
    list.push({ inv, at });
    creditsByTarget.set(targetId, list);
  }

  const priorById = new Map<string, IssuedInvoiceSnapshot>();
  for (const [i, prior] of priorIssued.entries()) {
    priorById.set(prior.id, prior);
    const curEntry = currentById.get(prior.id);
    const watermark = Object.hasOwn(seriesAfter, prior.series) ? (seriesAfter[prior.series] ?? 0) : 0;
    if (curEntry === undefined) {
      if (prior.number > watermark) {
        out.push(
          finding(
            'tax/issued-invoice-deleted',
            `priorIssued[${i}]`,
            `previously issued document ${prior.id} (${prior.series}#${prior.number}) was deleted`,
            'Never delete an issued invoice; keep it immutable and issue a linked credit note.',
          ),
        );
      }
      continue;
    }

    const cur = curEntry.inv;
    const changed =
      cur.kind !== prior.kind ||
      cur.series !== prior.series ||
      cur.number !== prior.number ||
      cur.issuedDay !== prior.issuedDay ||
      cur.currency !== prior.currency ||
      cur.sellerTaxId !== prior.sellerTaxId ||
      (cur.buyerTaxId ?? '') !== (prior.buyerTaxId ?? '') ||
      cur.subtotalMinor !== prior.subtotalMinor ||
      cur.taxTotalMinor !== prior.taxTotalMinor ||
      cur.grossTotalMinor !== prior.grossTotalMinor ||
      (prior.contentHash !== undefined && cur.contentHash !== undefined && cur.contentHash !== prior.contentHash);

    if (changed) {
      out.push(
        finding(
          'tax/issued-invoice-mutated',
          curEntry.at,
          `previously issued document ${prior.id} was modified in place`,
          'Keep issued invoices immutable; issue a linked credit note referencing the original invoice id.',
        ),
      );
    }

    if (prior.status === 'issued' && cur.status !== 'issued' && !creditsByTarget.has(prior.id)) {
      out.push(
        finding(
          'tax/void-without-credit-note',
          curEntry.at,
          `issued document ${prior.id} changed status to ${cur.status} without a linked credit note`,
          'Issue a credit_note with creditNoteOf pointing to this invoice id.',
        ),
      );
    }
  }

  for (const [targetId, credits] of creditsByTarget) {
    const target: IssuedInvoiceSnapshot | undefined = currentById.get(targetId)?.inv ?? priorById.get(targetId);
    if (target === undefined) {
      for (const c of credits) {
        out.push(
          finding(
            'tax/orphan-credit-note',
            `${c.at}.creditNoteOf`,
            `credit note ${c.inv.id} references unknown invoice ${targetId}`,
            'Reference an existing issued invoice in this batch or priorIssued.',
          ),
        );
      }
      continue;
    }
    if (target.kind !== 'invoice') {
      for (const c of credits) {
        out.push(
          finding(
            'tax/credit-note-target-invalid',
            `${c.at}.creditNoteOf`,
            `credit note ${c.inv.id} targets ${target.kind} ${targetId} instead of an invoice`,
            'Point creditNoteOf to the original invoice id.',
          ),
        );
      }
      continue;
    }

    let creditedAbs = 0n;
    for (const c of credits) {
      if (c.inv.currency !== target.currency || c.inv.sellerTaxId !== target.sellerTaxId) {
        out.push(
          finding(
            'tax/credit-note-mismatch',
            c.at,
            `credit note ${c.inv.id} currency/seller differs from original invoice ${targetId}`,
            'Match the original invoice currency and sellerTaxId on every credit note.',
          ),
        );
      }
      if (isSafeWhole(c.inv.grossTotalMinor)) {
        const gross = BigInt(c.inv.grossTotalMinor);
        creditedAbs += gross < 0n ? -gross : gross;
      }
    }

    if (isSafeWhole(target.grossTotalMinor) && creditedAbs > BigInt(target.grossTotalMinor)) {
      const last = credits[credits.length - 1];
      out.push(
        finding(
          'tax/credit-note-exceeds-original',
          last?.at ?? `invoices.${targetId}`,
          `total credit notes (${creditedAbs}) exceed original invoice ${targetId} gross (${target.grossTotalMinor})`,
          'Cap total credit notes at the original invoice grossTotalMinor.',
        ),
      );
    }
  }
}

/** Verifies an e-invoicing and indirect-tax batch deterministically with exact integer math. */
export function evaluateTaxEinvoiceBatch(input: TaxEinvoiceBatchInput): TaxEinvoiceReport {
  const out: Finding[] = [];
  const spec = TAX_REGIME_SPECS[input.policy.regime];
  const roundingMode: TaxRoundingMode = input.policy.roundingMode ?? spec.defaultRoundingMode;
  const roundingLevel: TaxRoundingLevel = input.policy.roundingLevel ?? 'line';
  const mandatoryEinvoice = input.policy.mandatoryEinvoice ?? spec.mandatoryEinvoice;
  const seriesAfter = input.policy.seriesAfter ?? {};
  const customPattern = compileCustomPattern(input.policy.customTaxIdPattern, out);

  let allowedRates: ReadonlySet<number> | null = null;
  if (input.policy.allowedTaxRatesBps !== undefined) {
    const valid: number[] = [];
    for (const [i, r] of input.policy.allowedTaxRatesBps.entries()) {
      if (!isSafeWhole(r) || r < 0 || r > 10_000) {
        out.push(
          finding(
            'tax/bad-policy',
            `policy.allowedTaxRatesBps[${i}]`,
            `rate ${String(r)} is not a whole integer in 0..10000`,
            'Use integer basis points such as 0, 500, 800, 1000.',
          ),
        );
      } else {
        valid.push(r);
      }
    }
    allowedRates = new Set(valid);
  }

  const seenIds = new Set<string>();
  const totals = new Map<string, { subtotal: bigint; tax: bigint; gross: bigint }>();
  let checkedInvoices = 0;
  let checkedCreditNotes = 0;

  for (const [i, inv] of input.invoices.entries()) {
    const at = `invoices[${i}]`;
    if (inv.kind === 'credit_note') checkedCreditNotes++;
    else checkedInvoices++;

    if (inv.id.trim().length === 0) {
      out.push(finding('tax/missing-invoice-id', `${at}.id`, 'document has no id', 'Assign a unique document id.'));
    } else if (seenIds.has(inv.id)) {
      out.push(finding('tax/duplicate-invoice-id', `${at}.id`, `document id ${inv.id} appears more than once`, 'Keep ids unique.'));
    } else {
      seenIds.add(inv.id);
    }

    if (inv.series.trim().length === 0) {
      out.push(finding('tax/missing-series', `${at}.series`, `document ${inv.id} has no series`, 'Assign a series code.'));
    }
    if (isoDay(inv.issuedDay) === null) {
      out.push(finding('tax/bad-issued-day', `${at}.issuedDay`, `issuedDay "${inv.issuedDay}" is not a real day`, 'Write YYYY-MM-DD.'));
    }

    const invRegime = inv.regime ?? input.policy.regime;
    const invSpec = TAX_REGIME_SPECS[invRegime];
    if (!validateTaxId(inv.sellerTaxId, invRegime, customPattern)) {
      out.push(
        finding(
          'tax/invalid-seller-tax-id',
          `${at}.sellerTaxId`,
          `sellerTaxId "${inv.sellerTaxId}" does not match ${invRegime} tax-ID format`,
          `Use a valid ${invRegime} tax identifier (e.g. ${invSpec.taxIdExample}).`,
        ),
      );
    }

    if (inv.buyerTaxId !== undefined && inv.buyerTaxId !== '') {
      const buyerRegime = inv.buyerRegime ?? invRegime;
      const buyerSpec = TAX_REGIME_SPECS[buyerRegime];
      if (!validateTaxId(inv.buyerTaxId, buyerRegime, buyerRegime === invRegime ? customPattern : undefined)) {
        out.push(
          finding(
            'tax/invalid-buyer-tax-id',
            `${at}.buyerTaxId`,
            `buyerTaxId "${inv.buyerTaxId}" does not match ${buyerRegime} tax-ID format`,
            `Use a valid ${buyerRegime} tax identifier (e.g. ${buyerSpec.taxIdExample}).`,
          ),
        );
      }
    } else if (input.policy.requireBuyerTaxId === true) {
      out.push(
        finding(
          'tax/missing-buyer-tax-id',
          `${at}.buyerTaxId`,
          `document ${inv.id} requires buyerTaxId under policy`,
          'Provide a valid buyerTaxId for B2B e-invoicing.',
        ),
      );
    }

    checkInvoiceLines(inv, at, roundingMode, roundingLevel, allowedRates, out);

    if (mandatoryEinvoice && inv.status === 'issued') {
      checkEinvoiceProof(inv, at, out);
    }

    if (isSafeWhole(inv.subtotalMinor) && isSafeWhole(inv.taxTotalMinor) && isSafeWhole(inv.grossTotalMinor)) {
      const cur = totals.get(inv.currency) ?? { subtotal: 0n, tax: 0n, gross: 0n };
      cur.subtotal += BigInt(inv.subtotalMinor);
      cur.tax += BigInt(inv.taxTotalMinor);
      cur.gross += BigInt(inv.grossTotalMinor);
      totals.set(inv.currency, cur);
    }
  }

  out.push(
    ...checkInvoiceSequence(
      input.invoices.map((inv) => ({ series: inv.series, number: inv.number })),
      seriesAfter,
    ),
  );

  checkImmutabilityAndCredits(input.invoices, input.priorIssued ?? [], seriesAfter, out);

  const totalsByCurrency: Record<string, TaxCurrencyTotals> = {};
  for (const [currency, sum] of [...totals.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    totalsByCurrency[currency] = {
      subtotalMinor: String(sum.subtotal),
      taxMinor: String(sum.tax),
      grossMinor: String(sum.gross),
    };
  }

  return {
    schema: TAX_EINVOICE_SCHEMA,
    ok: out.length === 0,
    regime: input.policy.regime,
    mandatoryEinvoice,
    roundingMode,
    checkedInvoices,
    checkedCreditNotes,
    totalsByCurrency,
    findings: out,
  };
}
