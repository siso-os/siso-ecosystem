// form-wizard core: typed per-step validation, forward-only-when-valid navigation, draft JSON round trip and
// a deterministic submit payload whose Idempotency-Key is a hash of the canonical values.
import { assertNever, canonicalJson, idempotencyKey, isRecord, parseCellInput, parseJson } from "../../contract/index.ts";
import type { CellValue, FieldDef } from "../../contract/index.ts";
import type { SectionInput } from "../shared.core.ts";

export interface WizardState {
  readonly steps: readonly SectionInput[];
  readonly index: number;
  readonly reached: number;
  readonly drafts: Readonly<Record<string, string>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly submitted: SubmitPayload | null;
}

export interface SubmitPayload {
  readonly values: Readonly<Record<string, CellValue>>;
  readonly idempotencyKey: string;
  /** Canonical JSON body (bigint money as digit strings), byte-stable for the same answers. */
  readonly body: string;
}

export type WizardEvent =
  | { readonly type: "input"; readonly field: string; readonly text: string }
  | { readonly type: "next" }
  | { readonly type: "back" }
  | { readonly type: "goto"; readonly index: number }
  | { readonly type: "submit"; readonly scope: string };

export function createWizard(steps: readonly SectionInput[], drafts: Readonly<Record<string, string>> = {}): WizardState {
  if (steps.length === 0) throw new TypeError("a wizard needs at least one step");
  return { steps, index: 0, reached: 0, drafts, errors: {}, submitted: null };
}

const allFields = (s: WizardState): FieldDef[] => s.steps.flatMap((st) => [...st.fields]);

function validate(fields: readonly FieldDef[], drafts: Readonly<Record<string, string>>): { values: Record<string, CellValue>; errors: Record<string,
  string> } {
  const values: Record<string, CellValue> = {}, errors: Record<string, string> = {};
  for (const f of fields) {
    const r = parseCellInput(f, drafts[f.key] ?? "");
    if (r.ok) values[f.key] = r.value; else errors[f.key] = r.error;
  }
  return { values, errors };
}

export function stepErrors(s: WizardState, index: number): Record<string, string> {
  const step = s.steps[index];
  return step === undefined ? {} : validate(step.fields, s.drafts).errors;
}

export function reduceWizard(s: WizardState, e: WizardEvent): WizardState {
  switch (e.type) {
    case "input": {
      if (!allFields(s).some((f) => f.key === e.field)) return s;
      const errors: Record<string, string> = { ...s.errors };
      delete errors[e.field];
      return { ...s, drafts: { ...s.drafts, [e.field]: e.text }, errors, submitted: null };
    }
    case "next": {
      const errors = stepErrors(s, s.index);
      if (Object.keys(errors).length > 0) return { ...s, errors };
      const index = Math.min(s.index + 1, s.steps.length - 1);
      return { ...s, index, reached: Math.max(s.reached, index), errors: {} };
    }
    case "back":
      return { ...s, index: Math.max(0, s.index - 1), errors: {} };
    case "goto":
      // Only steps already reached are reachable by jump; forward progress goes through validation.
      return e.index >= 0 && e.index <= s.reached ? { ...s, index: e.index, errors: {} } : s;
    case "submit": {
      const { values, errors } = validate(allFields(s), s.drafts);
      if (Object.keys(errors).length > 0) {
        const firstBad = s.steps.findIndex((st) => st.fields.some((f) => errors[f.key] !== undefined));
        return { ...s, errors, index: firstBad < 0 ? s.index : firstBad };
      }
      const body = canonicalJson(values);
      return { ...s, errors: {}, submitted: { values, body, idempotencyKey: idempotencyKey(e.scope, values) } };
    }
    default: return assertNever(e);
  }
}

export type StepStatus = "done" | "current" | "upcoming";

export function progress(s: WizardState): { id: string; title: string; status: StepStatus }[] {
  return s.steps.map((st, i) => ({ id: st.id, title: st.title, status: i === s.index ? "current" : i < s.index ? "done" : "upcoming" }));
}

/** Draft as stable JSON (sorted keys), safe to stash and restore; never contains parsed values. */
export function serializeDraft(s: WizardState): string {
  return canonicalJson({ step: s.index, reached: s.reached, drafts: s.drafts });
}

/** Restores a draft into the given steps; unknown fields are dropped, bad input fails closed to a fresh wizard. */
export function restoreDraft(steps: readonly SectionInput[], json: string): WizardState {
  const fresh = createWizard(steps);
  let v: unknown;
  try {
    v = parseJson(json, "draft");
  } catch {
    return fresh;
  }
  if (!isRecord(v) || !isRecord(v["drafts"])) return fresh;
  const known = new Set(allFields(fresh).map((f) => f.key));
  const drafts: Record<string, string> = {};
  for (const [k, text] of Object.entries(v["drafts"])) if (known.has(k) && typeof text === "string") drafts[k] = text;
  const reached = typeof v["reached"] === "number" && Number.isInteger(v["reached"]) ? Math.max(0, Math.min(v["reached"], steps.length - 1)) : 0;
  const step = typeof v["step"] === "number" && Number.isInteger(v["step"]) ? Math.max(0, Math.min(v["step"], reached)) : 0;
  return { ...fresh, drafts, reached, index: step };
}

export function submitRequest(p: SubmitPayload, path: string): { method: "POST"; path: string; headers: Record<string, string>; body: string } {
  return { method: "POST", path, headers: { "Content-Type": "application/json", "Idempotency-Key": p.idempotencyKey }, body: p.body };
}
