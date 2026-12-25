// Canonical JSON + integrity seals. Pure: no I/O, no clock, no randomness (hashing is the pure contract SHA-256).
// A seal is SHA-256 over the canonical JSON of a record (keys sorted, no whitespace). With a key it is an
// HMAC-SHA256, which also proves who wrote it; without one it proves only that nobody edited the record.
// The `alg` field says which, so nobody mistakes the second for the first.
import { digestEqual, hmacSha256Hex, isRecord, sha256Hex } from "../contract/index.ts";

export { isRecord, sha256Hex };
export type Seal = { readonly alg: "sha256" | "hmac-sha256"; readonly digest: string };

/** Deterministic JSON: object keys sorted at every depth, `undefined` members dropped, non-finite numbers refused. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`CANONICAL_NON_FINITE: ${String(value)}`);
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item: unknown) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).toSorted();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new Error(`CANONICAL_UNSUPPORTED: ${typeof value}`);
}

export function sealOf(body: unknown, key?: string): Seal {
  const text = canonicalJson(body);
  if (key !== undefined && key !== "") return { alg: "hmac-sha256", digest: hmacSha256Hex(key, text) };
  return { alg: "sha256", digest: sha256Hex(text) };
}

export function isSeal(value: unknown): value is Seal {
  return isRecord(value) && (value["alg"] === "sha256" || value["alg"] === "hmac-sha256") &&
    typeof value["digest"] === "string" && /^[0-9a-f]{64}$/.test(value["digest"]);
}

/** True when `seal` matches `body`. An HMAC seal needs the key; without it the answer is false, never a guess. */
export function verifySeal(body: unknown, seal: Seal, key?: string): boolean {
  if (seal.alg === "hmac-sha256" && (key === undefined || key === "")) return false;
  const expected = sealOf(body, seal.alg === "hmac-sha256" ? key : undefined);
  return digestEqual(expected.digest, seal.digest);
}

/** Splits `{ ...body, seal }` into its body. */
export function withoutSeal(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) if (k !== "seal") body[k] = v;
  return body;
}
