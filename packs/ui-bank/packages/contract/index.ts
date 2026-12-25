// Door: the contract every other package builds on (money, text safety, capabilities, idempotency, JSON, dates, fields).
export { assertNever } from "./exhaustive.core.ts";
export { MoneyError, MINOR_DIGITS, CURRENCY_SYMBOL, parseCurrency, minorDigits, toMinor, sumMinor, minorToPlain, formatMinor, parseMajorInput,
  deltaBasisPoints, formatBasisPoints } from "./money.core.ts";
export type { MinorUnits, CurrencyCode } from "./money.core.ts";
export { escapeHtml, isSafeLabel, isSlug, SLUG } from "./text.core.ts";
export { ACTIONS, isCapability, isWriteCapability, parseCapability } from "./capability.core.ts";
export type { Action, Capability } from "./capability.core.ts";
export { canonicalJson, fnv1a64, idempotencyKey } from "./idempotency.core.ts";
export type { Canonicalisable, Json } from "./idempotency.core.ts";
export { ParseError, parseJson, isRecord, isList } from "./json.core.ts";
export { isIsoDate, formatIsoDate, formatPeriod, periodOf } from "./date.core.ts";
export type { IsoDate } from "./date.core.ts";
export { FIELD_KINDS, INT_UNITS, TEXT_FORMATS, FieldError, defineField, titleCase, parseCell, formatCell, plainCell, readCell, showCell, titleField,
  compareCells, parseCellInput } from "./field.core.ts";
export type { FieldKind, IntUnit, TextFormat, FieldDef, FieldOptions, CellValue, Row, InputResult } from "./field.core.ts";
export { sha256, sha256Hex, hmacSha256Hex, toHex, digestEqual } from "./sha256.core.ts";
