// Door: canonical JSON, integrity seals, compiled-module seals and the GapReceipt schema shared by mcp, gate, crucible and genome.
export { canonicalJson, sealOf, isSeal, verifySeal, withoutSeal, isRecord, sha256Hex } from "../seal.core.ts";
export type { Seal } from "../seal.core.ts";
export { MODULE_SEAL_PREFIX, stampModule, readModuleSeal } from "../module-seal.core.ts";
export type { ModuleSeal } from "../module-seal.core.ts";
export { GAP_SCHEMA, GAP_ID, looksSecret, checkGapInput, makeGapReceipt, parseGapReceipt, parseGapLog } from "../gap-receipt.core.ts";
export type { GapReceipt, GapInput, GapSource, FieldError, Checked } from "../gap-receipt.core.ts";
