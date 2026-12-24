// Parse, don't validate: untrusted input in, branded value or error out.
import { err, ok } from './brand.ts';
import type { ActorId, Cents, MonotonicMs, NonEmptyString, Parsed } from './brand.ts';
import { DEFAULT_GRAMMAR, createCapabilityParser } from './capability.ts';
import type { Capability } from './capability.ts';

/** Largest cents value accepted at the boundary (one trillion units). */
export const MAX_CENTS = 100_000_000_000_000;

const ACTOR_RX = /^(creator|staff|system):[A-Za-z0-9_-]{1,64}$/;

/**
 * An amount of money has one zero: -0 becomes 0 and every other amount is kept as it is.
 *
 * @requires Number.isSafeInteger(value)
 * @ensures result === value && !Object.is(result, -0)
 */
export function oneZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function parseCents(input: unknown): Parsed<Cents> {
  if (typeof input !== 'number') return err(`cents: expected number, got ${typeof input}`);
  if (!Number.isSafeInteger(input)) return err(`cents: expected integer minor units, got ${input}`);
  if (Math.abs(input) > MAX_CENTS) return err(`cents: |${input}| exceeds ${MAX_CENTS}`);
  return ok(oneZero(input) as Cents);
}

export function parseNonNegativeCents(input: unknown): Parsed<Cents> {
  const parsed = parseCents(input);
  if (parsed.ok && parsed.value < 0) return err(`cents: expected >= 0, got ${parsed.value}`);
  return parsed;
}

export function parseNonEmptyString(input: unknown): Parsed<NonEmptyString> {
  if (typeof input !== 'string') return err(`string: expected string, got ${typeof input}`);
  const trimmed = input.trim();
  if (trimmed.length === 0) return err('string: expected non-empty text');
  return ok(trimmed as NonEmptyString);
}

/** The strict `area:verb` grammar for this repo's own capabilities; Acme's wider grammar is configured per caller. */
export const parseCapability: (input: unknown) => Parsed<Capability> = createCapabilityParser({
  ...DEFAULT_GRAMMAR,
  separators: [':'],
  segment: '[a-z][a-z0-9-]*',
  maxSegments: 2,
});

export function parseActorId(input: unknown): Parsed<ActorId> {
  const text = parseNonEmptyString(input);
  if (!text.ok) return err(`actor: ${text.error}`);
  if (!ACTOR_RX.test(text.value)) return err(`actor: "${text.value}" must look like "creator:<id>", "staff:<id>" or "system:<id>"`);
  return ok(text.value as string as ActorId);
}

export function parseMonotonicMs(input: unknown): Parsed<MonotonicMs> {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) {
    return err(`monotonic-ms: expected non-negative integer, got ${String(input)}`);
  }
  return ok(input as MonotonicMs);
}

/** Unwraps a parse result at a trusted seam (tests, fixtures); throws with the parse error. */
export function must<T>(parsed: Parsed<T>): T {
  if (!parsed.ok) throw new TypeError(parsed.error);
  return parsed.value;
}
