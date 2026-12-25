// Deterministic Idempotency-Key: the same scope and payload always give the same key, so a retried
// write is recognised by the server ledger. Canonical JSON sorts keys and writes bigint as a digit string.

export type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };
export type Canonicalisable = null | boolean | number | bigint | string | readonly Canonicalisable[] | { readonly [k: string]: Canonicalisable | undefined };

export function canonicalJson(value: Canonicalisable): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (isList(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const keys = Object.keys(value).toSorted();
  const parts: string[] = [];
  for (const k of keys) {
    const v = value[k];
    if (v !== undefined) parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

function isList(v: Canonicalisable): v is readonly Canonicalisable[] {
  return Array.isArray(v);
}

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK = 0xffffffffffffffffn;

/** FNV-1a 64-bit over the UTF-16 code units of the text, as 16 hex digits. */
export function fnv1a64(text: string): string {
  let h = FNV_OFFSET;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * FNV_PRIME) & MASK;
  }
  return h.toString(16).padStart(16, "0");
}

export function idempotencyKey(scope: string, payload: Canonicalisable): string {
  return `idem-${scope}-${fnv1a64(`${scope}\n${canonicalJson(payload)}`)}`;
}
