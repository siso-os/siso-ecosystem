// Branded types and the parse result every boundary parser returns: a value of a branded type exists only after a
// parser accepted it.
declare const brand: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

/** Integer minor units (cents). Never a float. */
export type Cents = Brand<number, 'Cents'>;
/** A stable actor id such as `creator:ava` or `staff:7`. */
export type ActorId = Brand<string, 'ActorId'>;
/** Logical monotonic milliseconds; never wall-clock. */
export type MonotonicMs = Brand<number, 'MonotonicMs'>;
/** A trimmed, non-empty string. */
export type NonEmptyString = Brand<string, 'NonEmptyString'>;

export type ParseOk<T> = { readonly ok: true; readonly value: T };
export type ParseErr = { readonly ok: false; readonly error: string };
export type Parsed<T> = ParseOk<T> | ParseErr;

export const ok = <T>(value: T): ParseOk<T> => ({ ok: true, value });
export const err = (error: string): ParseErr => ({ ok: false, error });
