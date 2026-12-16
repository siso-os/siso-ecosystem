// Open on read. A closed enum parsed at a release boundary turns every new member into a failure: during a rolling
// deploy the new schema can hold a value the old build has never heard of, and Acme's #2900 answered 500 for it.
// parseBoundaryEnum keeps the unknown member as data, so the caller decides (show it, skip it, log it), and nothing
// throws. Writes stay closed: a writer must still use a known member.
import { err, ok } from './brand.ts';
import type { Parsed } from './brand.ts';

export type BoundaryValue<T extends string> =
  | { readonly kind: 'known'; readonly value: T }
  | { readonly kind: 'unknown'; readonly raw: string };

export function parseBoundaryEnum<const T extends string>(known: readonly T[], input: unknown): Parsed<BoundaryValue<T>> {
  if (typeof input !== 'string') return err(`enum: expected string, got ${input === null ? 'null' : typeof input}`);
  return (known as readonly string[]).includes(input)
    ? ok({ kind: 'known', value: input as T })
    : ok({ kind: 'unknown', raw: input });
}

/** A list read at a boundary: known members kept typed, unknown ones kept raw and counted, non-strings refused. */
export function parseBoundaryList<const T extends string>(known: readonly T[], input: unknown): Parsed<{ readonly known: readonly T[]; readonly unknown: readonly string[] }> {
  if (!Array.isArray(input)) return err(`enum list: expected array, got ${typeof input}`);
  const k: T[] = [];
  const u: string[] = [];
  for (const [i, item] of input.entries()) {
    const one = parseBoundaryEnum(known, item);
    if (!one.ok) return err(`enum list [${i}]: ${one.error}`);
    if (one.value.kind === 'known') k.push(one.value.value);
    else u.push(one.value.raw);
  }
  return ok({ known: k, unknown: u });
}
