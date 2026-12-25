// Provenance seal for compiled modules. The compiler stamps line 1 with the SHA-256 of every byte after it;
// the gate re-hashes. "Do not edit by hand" becomes checkable: one edited byte turns the seal "broken".
import { digestEqual, sha256Hex } from "../contract/index.ts";

export const MODULE_SEAL_PREFIX = "// siso-ui-bank:sealed";
const SEAL_LINE = /^\/\/ siso-ui-bank:sealed organ=([a-z][a-z0-9-]{1,47}) sha256=([0-9a-f]{64})$/;

export type ModuleSeal = { readonly state: "none" } | { readonly state: "broken" } | { readonly state: "valid"; readonly organ: string };

/** Prepends the seal line for `organ` to `body`. */
export function stampModule(organ: string, body: string): string {
  return `${MODULE_SEAL_PREFIX} organ=${organ} sha256=${sha256Hex(body)}\n${body}`;
}

/** Reads and verifies a module's seal line. */
export function readModuleSeal(source: string): ModuleSeal {
  const nl = source.indexOf("\n");
  const first = nl < 0 ? source : source.slice(0, nl);
  if (!first.startsWith(MODULE_SEAL_PREFIX)) return { state: "none" };
  const m = SEAL_LINE.exec(first);
  const organ = m?.[1], digest = m?.[2];
  if (organ === undefined || digest === undefined || nl < 0) return { state: "broken" };
  return digestEqual(sha256Hex(source.slice(nl + 1)), digest) ? { state: "valid", organ } : { state: "broken" };
}
