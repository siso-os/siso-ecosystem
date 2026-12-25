/**
 * GapReceipt: the one record every bypass of the Bank leaves behind. Agents log one through the MCP
 * tool when no organ fits; the gate writes one for every signed escape hatch. Promotion decisions
 * belong to Bedrock `evolve`.
 *
 * Pure: the clock and the seal key come in as arguments.
 */
import { parseJson } from "../contract/index.ts";
import { isRecord, isSeal, sealOf, sha256Hex, canonicalJson, verifySeal, withoutSeal } from "./seal.core.ts";
import type { Seal } from "./seal.core.ts";

export const GAP_SCHEMA = "siso.ui-bank.gap/1" as const;
export type GapSource = "mcp" | "gate" | "cli";

export type GapReceipt = {
  schema: typeof GAP_SCHEMA;
  gapId: string;
  repoId: string;
  screenIntent: string;
  blockedOrgan: string | null;
  reason: string;
  customLocWritten: number;
  tokensSpentEst: number | null;
  source: GapSource;
  at: string;
  seal: Seal;
};

export type GapInput = {
  gapId?: string;
  repoId: string;
  screenIntent: string;
  blockedOrgan?: string | null;
  reason: string;
  customLocWritten: number;
  tokensSpentEst?: number | null;
};

export type FieldError = { path: string; message: string };
export type Checked<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

export const GAP_ID = /^gap[-_:][A-Za-z0-9._:-]{2,63}$/i;
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/;
const ORGAN_ID = /^[a-z][a-z0-9-]{1,47}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** Shapes of credentials that must never be written into a shared log. */
const SECRET_SHAPES = [/\bsk-[A-Za-z0-9_-]{16,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./];

export const looksSecret = (text: string): boolean => SECRET_SHAPES.some((shape) => shape.test(text));

function readText(errors: FieldError[], input: Record<string, unknown>, key: string, min: number, max: number): string {
  const value = input[key];
  if (typeof value !== "string") { errors.push({ path: `$.${key}`, message: "must be a string" }); return ""; }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) errors.push({ path: `$.${key}`, message: `length must be ${min}..${max}` });
  if (looksSecret(trimmed)) errors.push({ path: `$.${key}`, message: "looks like a credential; refusing to log it" });
  return trimmed;
}

function count(errors: FieldError[], input: Record<string, unknown>, key: string, nullable: boolean): number | null {
  const value = input[key];
  if ((value === undefined || value === null) && nullable) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000) {
    errors.push({ path: `$.${key}`, message: "must be an integer 0..1000000" });
    return 0;
  }
  return value;
}

/** Validates untrusted input (an MCP argument object, a CLI JSON blob) into a GapInput. */
export function checkGapInput(input: unknown): Checked<GapInput> {
  if (!isRecord(input)) return { ok: false, errors: [{ path: "$", message: "must be an object" }] };
  const errors: FieldError[] = [];
  const repoId = readText(errors, input, "repoId", 1, 96);
  if (repoId && !REPO_ID.test(repoId)) errors.push({ path: "$.repoId", message: "must match [A-Za-z0-9][A-Za-z0-9._/-]*" });
  const screenIntent = readText(errors, input, "screenIntent", 3, 200);
  const reason = readText(errors, input, "reason", 3, 500);
  const customLocWritten = count(errors, input, "customLocWritten", false) ?? 0;
  const tokensSpentEst = count(errors, input, "tokensSpentEst", true);
  const blocked = input["blockedOrgan"];
  let blockedOrgan: string | null = null;
  if (typeof blocked === "string" && blocked.trim() !== "") {
    blockedOrgan = blocked.trim();
    if (!ORGAN_ID.test(blockedOrgan)) errors.push({ path: "$.blockedOrgan", message: "must be a kebab-case organ id" });
  } else if (blocked !== undefined && blocked !== null && blocked !== "") {
    errors.push({ path: "$.blockedOrgan", message: "must be a string or null" });
  }
  const rawGapId = input["gapId"];
  let gapId: string | undefined;
  if (rawGapId !== undefined) {
    if (typeof rawGapId !== "string" || !GAP_ID.test(rawGapId)) errors.push({ path: "$.gapId", message: "must match gap-<id>" });
    else gapId = rawGapId;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { ...(gapId ? { gapId } : {}), repoId, screenIntent, blockedOrgan, reason, customLocWritten, tokensSpentEst } };
}

/** Builds and seals a receipt. A receipt without a given gapId gets one derived from its content. */
export function makeGapReceipt(input: GapInput, source: GapSource, at: string, key?: string): GapReceipt {
  if (!ISO.test(at)) throw new Error(`GAP_BAD_TIME: ${at}`);
  const core = {
    repoId: input.repoId, screenIntent: input.screenIntent, blockedOrgan: input.blockedOrgan ?? null, reason: input.reason,
    customLocWritten: input.customLocWritten, tokensSpentEst: input.tokensSpentEst ?? null, source, at,
  };
  const gapId = input.gapId ?? `gap-${sha256Hex(canonicalJson(core)).slice(0, 12)}`;
  const body = { schema: GAP_SCHEMA, gapId, ...core };
  return { ...body, seal: sealOf(body, key) };
}

/** Parses one stored receipt, checking shape AND seal. Anything else is reported, never trusted. */
export function parseGapReceipt(value: unknown, key?: string): Checked<GapReceipt> {
  if (!isRecord(value)) return { ok: false, errors: [{ path: "$", message: "must be an object" }] };
  if (value["schema"] !== GAP_SCHEMA) return { ok: false, errors: [{ path: "$.schema", message: `must be ${GAP_SCHEMA}` }] };
  const checked = checkGapInput(value);
  if (!checked.ok) return checked;
  const errors: FieldError[] = [];
  const source = value["source"];
  if (source !== "mcp" && source !== "gate" && source !== "cli") errors.push({ path: "$.source", message: "must be mcp|gate|cli" });
  const at = value["at"];
  if (typeof at !== "string" || !ISO.test(at)) errors.push({ path: "$.at", message: "must be an ISO UTC timestamp" });
  const seal = value["seal"];
  if (!isSeal(seal)) errors.push({ path: "$.seal", message: "missing or malformed seal" });
  else if (!verifySeal(withoutSeal(value), seal, key)) errors.push({ path: "$.seal", message: "seal does not match the record" });
  if (typeof value["gapId"] !== "string") errors.push({ path: "$.gapId", message: "required" });
  if (errors.length > 0 || !isSeal(seal) || typeof at !== "string" || (source !== "mcp" && source !== "gate" && source !== "cli")) {
    return { ok: false, errors };
  }
  const input = checked.value;
  return {
    ok: true,
    value: {
      schema: GAP_SCHEMA, gapId: input.gapId ?? "", repoId: input.repoId, screenIntent: input.screenIntent,
      blockedOrgan: input.blockedOrgan ?? null, reason: input.reason, customLocWritten: input.customLocWritten,
      tokensSpentEst: input.tokensSpentEst ?? null, source, at, seal,
    },
  };
}

/** Parses a `.jsonl` log: good receipts in order, plus the line numbers it refused and why. */
export function parseGapLog(text: string, key?: string): { receipts: GapReceipt[]; rejected: Array<{ line: number; errors: FieldError[] }> } {
  const receipts: GapReceipt[] = [];
  const rejected: Array<{ line: number; errors: FieldError[] }> = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let value: unknown;
    try { value = parseJson(line); } catch { rejected.push({ line: index + 1, errors: [{ path: "$", message: "not JSON" }] }); continue; }
    const parsed = parseGapReceipt(value, key);
    if (parsed.ok) receipts.push(parsed.value);
    else rejected.push({ line: index + 1, errors: parsed.errors });
  }
  return { receipts, rejected };
}
