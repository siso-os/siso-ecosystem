// Money is integer minor units held as bigint. No float is ever created on any path in this file.

declare const minorBrand: unique symbol;
declare const currencyBrand: unique symbol;
export type MinorUnits = bigint & { readonly [minorBrand]: "MinorUnits" };
export type CurrencyCode = string & { readonly [currencyBrand]: "CurrencyCode" };

export class MoneyError extends Error {
  override readonly name = "MoneyError";
}

/** ISO 4217 minor-unit digits for the currencies the bank formats. */
export const MINOR_DIGITS: Readonly<Record<string, number>> = {
  USD: 2, EUR: 2, GBP: 2, AUD: 2, CAD: 2, NZD: 2, SGD: 2, CHF: 2, INR: 2,
  JPY: 0, KRW: 0, VND: 0, BHD: 3, KWD: 3,
};
export const CURRENCY_SYMBOL: Readonly<Record<string, string>> = {
  USD: "$", EUR: "€", GBP: "£", AUD: "A$", CAD: "C$", NZD: "NZ$", SGD: "S$", INR: "₹", JPY: "¥", KRW: "₩", VND: "₫",
};

export function parseCurrency(v: unknown): CurrencyCode {
  if (typeof v !== "string" || MINOR_DIGITS[v.toUpperCase()] === undefined) throw new MoneyError(`unknown currency: ${String(v)}`);
  return v.toUpperCase() as CurrencyCode;
}

export function minorDigits(currency: CurrencyCode): number {
  return MINOR_DIGITS[currency] ?? 2;
}

/** Accepts a bigint, a safe integer number, or a digit string. Anything with a fraction fails closed. */
export function toMinor(v: unknown): MinorUnits {
  if (typeof v === "bigint") return v as MinorUnits;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new MoneyError(`not integer minor units: ${v}`);
    return BigInt(v) as MinorUnits;
  }
  if (typeof v === "string" && /^-?\d{1,30}$/.test(v)) return BigInt(v) as MinorUnits;
  throw new MoneyError(`not integer minor units: ${String(v)}`);
}

export function sumMinor(parts: readonly MinorUnits[]): MinorUnits {
  let total = 0n;
  for (const p of parts) total += p;
  return total as MinorUnits;
}

const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** "1234.56" style text (no symbol, no grouping): exact, used by CSV and inline-edit drafts. */
export function minorToPlain(minor: MinorUnits, currency: CurrencyCode): string {
  const digits = minorDigits(currency);
  const neg = minor < 0n;
  const abs = (neg ? 0n - minor : minor).toString().padStart(digits + 1, "0");
  const whole = abs.slice(0, abs.length - digits);
  const frac = digits > 0 ? `.${abs.slice(abs.length - digits)}` : "";
  return `${neg ? "-" : ""}${whole}${frac}`;
}

/** "$1,234.56" / "-€12.00" / "1,200 BHD" style display text. */
export function formatMinor(minor: MinorUnits, currency: CurrencyCode): string {
  const plain = minorToPlain(minor < 0n ? ((0n - minor) as MinorUnits) : minor, currency);
  const [whole = "0", frac] = plain.split(".");
  const body = `${group(whole)}${frac === undefined ? "" : `.${frac}`}`;
  const sym = CURRENCY_SYMBOL[currency];
  const text = sym === undefined ? `${body} ${currency}` : `${sym}${body}`;
  return minor < 0n ? `-${text}` : text;
}

/** Parses typed major-unit text ("1,234.5", "-12", "$9.99") into minor units by string surgery, never a float. */
export function parseMajorInput(text: string, currency: CurrencyCode): MinorUnits {
  const digits = minorDigits(currency);
  const clean = text.trim().replace(/^[^\d-]+/, "").replace(/,/g, "");
  const m = /^(-?)(\d{1,24})(?:\.(\d+))?$/.exec(clean);
  if (m === null) throw new MoneyError(`not a money amount: ${text}`);
  const [, sign = "", whole = "0", frac = ""] = m;
  if (frac.length > digits) throw new MoneyError(`${currency} allows ${digits} decimal places: ${text}`);
  const minor = BigInt(`${whole}${frac.padEnd(digits, "0")}`);
  return (sign === "-" ? -minor : minor) as MinorUnits;
}

/** Signed change in basis points between two integers, rounded toward zero, integer math only. */
export function deltaBasisPoints(previous: bigint, current: bigint): bigint | null {
  if (previous === 0n) return null;
  const abs = previous < 0n ? -previous : previous;
  return ((current - previous) * 10000n) / abs;
}

/** "12.34%" from basis points, integer math only. */
export function formatBasisPoints(bp: bigint, signed = false): string {
  const neg = bp < 0n;
  const abs = neg ? -bp : bp;
  const text = `${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}%`;
  if (neg) return `-${text}`;
  return signed ? `+${text}` : text;
}
