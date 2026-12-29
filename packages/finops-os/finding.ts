// One shape for every finops finding, and the readers all money and time go through.
import { parseCents } from '../contract/index.ts';

export interface Finding {
  readonly rule: string;
  /** Where it is: a dotted path into the input. */
  readonly at: string;
  readonly message: string;
  readonly fix: string;
}
export const finding = (rule: string, at: string, message: string, fix: string): Finding => ({ rule, at, message, fix });

/** An amount in whole minor units of a named currency. Read from input, so nothing about it is trusted yet. */
export interface Money {
  readonly amountMinor: number;
  readonly currency: string;
}

// ISO 4217 minor units that are not 2. Every other listed code has two.
const DIGITS: Readonly<Record<string, number>> = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  CLF: 4,
  UYW: 4,
};
const CODES: ReadonlySet<string> = new Set([...Intl.supportedValuesOf('currency'), ...Object.keys(DIGITS)]);

/** How many decimal places a currency's minor unit stands for, or null when the code is not a currency. */
export const minorDigits = (currency: string): number | null => (CODES.has(currency) ? (DIGITS[currency] ?? 2) : null);

/** Everything wrong with one amount: no currency, an unknown one, a fraction, or a size that loses cents. */
export function checkMoney(money: Partial<Money>, at: string): Finding[] {
  const out: Finding[] = [],
    amount = parseCents(money.amountMinor);
  if (typeof money.currency !== 'string' || money.currency === '')
    out.push(finding('money/no-currency', at, 'the amount names no currency', 'Store the ISO 4217 code beside every amount.'));
  else if (minorDigits(money.currency) === null)
    out.push(
      finding('money/unknown-currency', at, `${money.currency} is not an ISO 4217 code`, 'Use the three capital letters, such as EUR.'),
    );
  if (!amount.ok)
    out.push(finding('money/not-whole-minor-units', at, amount.error, 'Store a whole number of the smallest unit: 1999, not 19.99.'));
  return out;
}
export const sumMinor = (amounts: readonly number[]): bigint => amounts.reduce((sum, a) => sum + BigInt(a), 0n);
