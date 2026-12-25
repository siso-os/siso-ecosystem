// Intent -> organ matcher and starter-spec builder. Pure and deterministic.
// The starter is a real compiler ScreenSpec (the shape packages/compiler parses), so the round trip
// query -> validate -> compile works with no translation. Answers fit TOKEN_BUDGET approximate tokens;
// the estimate is pessimistic (1 token per 3 UTF-8 bytes), so "fits the estimate" means "fits".
import { assertNever, titleCase } from "../contract/index.ts";
import type { CatalogOrgan } from "./organ-catalog.core.ts";
import { organIn } from "./organ-catalog.core.ts";

export const TOKEN_BUDGET = 180;
export const approxTokens = (text: string): number => Math.ceil(new TextEncoder().encode(text).length / 3);

/** The starter spec: a subset of the compiler ScreenSpec. Omitted keys take the compiler's defaults. */
export type StarterSpec = {
  id: string;
  title: string;
  organ: string;
  entity: string;
  capability: string;
  columns?: string[];
  sections?: { id: string; title: string; fields: string[] }[];
  bind?: Record<string, string>;
  metrics?: { field: string }[];
  actions?: { id: string; label: string; kind: "write"; capability: string; idempotent: true; reversibility?: string }[];
};
export type QueryInput = { intent: string; entityFields?: readonly string[]; maxResults?: number };
export type QueryResult = { organ: string | null; conf: "high" | "med" | "low" | "none"; why?: string; alt?: string[]; spec?: StarterSpec; next?: string };
export type Answer = { result: QueryResult; text: string; tokens: number };

const STOP = new Set(["a", "an", "the", "for", "of", "with", "and", "or", "to", "in", "on", "by", "my", "our", "page", "screen", "view", "ui", "show",
  "showing", "build", "make", "create", "need", "want", "that", "this", "all", "each", "every", "per", "using", "can", "user", "users", "i", "we", "me",
    "it", "its", "from", "into", "as", "is", "are", "be", "some", "new", "add", "allow", "let", "lets", "should", "sorting", "sortable", "strip", "when",
      "no", "exist"]);
const FIELD = /^[a-z][a-z0-9_]{0,31}$/;

const singular = (word: string): string =>
  word.length > 4 && word.endsWith("ies") ? `${word.slice(0,
    -3)}y` : word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;

export const tokens = (intent: string): string[] => intent.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w !== "").slice(0, 64);

export type Scored = { organ: CatalogOrgan; score: number; hits: string[] };

export function scoreOrgans(catalog: readonly CatalogOrgan[], intent: string): Scored[] {
  const forms = new Set(tokens(intent).flatMap((w) => [w, singular(w)]));
  return catalog.map((organ) => {
    const hits = Object.keys(organ.keywords).filter((k) => forms.has(k)).toSorted();
    return { organ, score: hits.reduce((sum, k) => sum + (organ.keywords[k] ?? 0), 0), hits };
  }).filter((s) => s.score > 0).toSorted((a, b) => b.score - a.score || (a.organ.id < b.organ.id ? -1 : 1));
}

/** The entity id the intent is about: the first word that is not a stopword, not one of the winning organ's
 * matched words, and not a word that names any organ outright (weight 3). "invoices table" -> "invoice". */
export function guessEntity(catalog: readonly CatalogOrgan[], intent: string, hits: readonly string[] = []): string {
  const words = new Set([...hits, ...catalog.flatMap((o) => Object.entries(o.keywords).filter(([, w]) => w === 3).map(([k]) => k))]);
  const word = tokens(intent).find((w) => !STOP.has(w) && !words.has(w) && !words.has(singular(w)) && /^[a-z]/.test(w));
  return word === undefined ? "record" : singular(word).slice(0, 24);
}

export function cleanFields(fields: readonly string[] | undefined): string[] {
  return [...new Set((fields ?? []).filter((f) => FIELD.test(f)))].slice(0, 8);
}

const DEFAULTS: Readonly<Record<CatalogOrgan["id"], readonly string[]>> = {
  "record-table": ["name", "status", "updated_on"],
  "ledger-money-view": ["date", "amount", "status"],
  "entity-detail-drawer": ["name", "status", "owner"],
  "approval-queue": ["title", "reversibility", "before", "after"],
  "kpi-telemetry-strip": ["date", "count"],
  "form-wizard": ["name", "email", "plan"],
};

/** The smallest spec the real compiler accepts for this organ, given an EDG entity with these fields. */
export function starterSpec(organ: CatalogOrgan, entity: string, given: readonly string[]): StarterSpec {
  const pool = given.filter((f) => f !== "id");
  const fields = pool.length > 0 ? pool : DEFAULTS[organ.id];
  const used = new Set<string>();
  const pick = (re: RegExp, fallback: string): string => {
    const hit = fields.find((f) => !used.has(f) && re.test(f)) ?? fallback;
    used.add(hit);
    return hit;
  };
  const base = { id: `${entity.replaceAll("_", "-")}-${
    organ.id.split("-")[0] ?? "screen"}`.replace(/[^a-z0-9-]/g, "").slice(0, 40), title: titleCase(entity), organ: organ.id, entity, capability: `${
      entity}:list` };
  const write = (id: string, label: string, action: "create" | "update", reversibility?: string): NonNullable<StarterSpec["actions"]>[number] =>
    ({ id, label, kind: "write", capability: `${entity}:${action}`, idempotent: true, ...(reversibility === undefined ? {} : { reversibility }) });
  switch (organ.id) {
    case "record-table":
      return { ...base, columns: fields.slice(0, 6) };
    case "ledger-money-view": {
      const bind = { amount: pick(/amount|total|minor|price|sum|balance/i, "amount"), status: pick(/status|state/i, "status"), date: pick(/date|_on$|_at$/,
        "date") };
      return { ...base, columns: [bind.date, bind.amount, bind.status, ...fields.filter((f) => !used.has(f))].slice(0, 6), bind };
    }
    case "entity-detail-drawer":
      return { ...base, columns: fields.slice(0, 3), sections: [{ id: "details", title: "Details", fields: fields.slice(0, 6) }] };
    case "approval-queue":
      return { ...base, bind: { title: pick(/title|subject|name/i, "title"), reversibility: pick(/revers/i, "reversibility"),
        before: pick(/before|old|from/i, "before"), after: pick(/after|new/i, "after") },
        actions: [write("approve", "Approve", "update", "money"), write("reject", "Reject", "update")] };
    case "kpi-telemetry-strip": {
      const date = pick(/date|week|day|_on$|_at$/, "date");
      const metrics = fields.filter((f) => f !== date && !/^(name|title|label|status|state|notes?)$/i.test(f)).slice(0, 3);
      return { ...base, bind: { date }, metrics: (metrics.length > 0 ? metrics : ["count"]).map((field) => ({ field })) };
    }
    case "form-wizard": {
      const sections: { id: string; title: string; fields: string[] }[] = [];
      for (let i = 0; i < Math.min(fields.length, 6); i += 2) sections.push({ id: `step-${sections.length + 1}`, title: `Step ${
        sections.length + 1}`, fields: fields.slice(i, i + 2) });
      return { ...base, sections, actions: [write("submit", "Submit", "create")] };
    }
    default: return assertNever(organ.id);
  }
}

/** Drops detail until the serialized result fits the budget. Every rung that keeps a spec keeps a valid one. */
export function fitBudget(full: QueryResult, budget = TOKEN_BUDGET): Answer {
  const trim = (spec: StarterSpec, keep: number): StarterSpec => ({
    ...spec,
    ...(spec.columns === undefined ? {} : { columns: spec.columns.slice(0, keep) }),
    ...(spec.sections === undefined ? {} : { sections: spec.sections.slice(0, keep).map((s) => ({ ...s, fields: s.fields.slice(0, Math.max(1,
      keep - 1)) })) }),
  });
  const { alt: _alt, ...noAlt } = full;
  const { why: _why, ...bare } = noAlt;
  const rungs: QueryResult[] = [
    full,
    noAlt,
    { ...noAlt, ...(full.spec === undefined ? {} : { spec: trim(full.spec, 3) }) },
    { ...bare, ...(full.spec === undefined ? {} : { spec: trim(full.spec, 2) }) },
    { organ: full.organ, conf: full.conf, ...(full.next === undefined ? {} : { next: full.next }) },
  ];
  for (const result of rungs) {
    const text = JSON.stringify(result);
    const count = approxTokens(text);
    if (count <= budget) return { result, text, tokens: count };
  }
  throw new Error("TOKEN_BUDGET_UNREACHABLE");
}

export function queryBank(catalog: readonly CatalogOrgan[], input: QueryInput): Answer {
  const scored = scoreOrgans(catalog, input.intent);
  const top = scored[0];
  if (top === undefined) return fitBudget({ organ: null, conf: "none", why: "no organ keyword matched", next: "ui_bank_log_gap" });
  const margin = top.score - (scored[1]?.score ?? 0);
  const conf = top.score >= 3 && margin >= 1 ? "high" : top.score >= 2 ? "med" : "low";
  const maxResults = Math.min(3, Math.max(1, Math.floor(input.maxResults ?? 1)));
  const alt = scored.slice(1, maxResults).map((s) => s.organ.id);
  return fitBudget({
    organ: top.organ.id, conf, why: top.hits.slice(0, 4).join(","),
    ...(alt.length > 0 ? { alt } : {}),
    spec: starterSpec(top.organ, guessEntity(catalog, input.intent, top.hits), cleanFields(input.entityFields)),
  });
}

/** The starter spec for a named organ (CLI `--spec-template`). */
export function specTemplate(catalog: readonly CatalogOrgan[], organId: string, entity = "record", fields?: readonly string[]): StarterSpec | null {
  const organ = organIn(catalog, organId);
  if (organ === undefined) return null;
  return starterSpec(organ, /^[a-z][a-z0-9_]{0,31}$/.test(entity) ? entity : "record", cleanFields(fields));
}
