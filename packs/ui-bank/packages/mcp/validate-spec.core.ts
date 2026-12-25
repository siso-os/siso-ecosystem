// Validates a screen spec with the REAL compiler: parseEdg + validateScreen (packages/compiler), the same
// fail-closed checks `build:examples` runs. Never throws for bad input: every issue comes back with its path.
import { ScreenSpecError, parseEdg, validateScreen } from "../compiler/core/compiler.api.ts";
import type { Issue } from "../compiler/index.ts";

export const MAX_ERRORS = 20;
export type SpecCheck =
  | { readonly ok: true; readonly organ: string; readonly entity: string; readonly capability: string; readonly columns: number; readonly actions: number }
  | { readonly ok: false; readonly stage: "edg" | "screen"; readonly errors: readonly Issue[] };

export function validateSpec(screenSpec: unknown, edgRaw: unknown): SpecCheck {
  let stage: "edg" | "screen" = "edg";
  try {
    const edg = parseEdg(edgRaw);
    stage = "screen";
    const r = validateScreen(screenSpec, edg);
    return { ok: true, organ: r.organ.id, entity: r.entity.id, capability: r.capability, columns: r.columns.length, actions: r.actions.length };
  } catch (err) {
    if (err instanceof ScreenSpecError) return { ok: false, stage, errors: err.issues.slice(0, MAX_ERRORS) };
    throw err;
  }
}
