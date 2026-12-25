// Bedrock EDG v2 (the one EDG for every SISO repo) and ScreenSpec, parsed strictly. Unknown keys, floats,
// unsafe text and bad shapes are collected as typed issues and thrown together (fail closed, all at once).
import { EdgSpecError, ENTITY_KEYS, FIELD_OPTIONS, FIELD_TYPES, GRAPH_KEYS, parseGraph, SENSITIVITIES } from "../edg/graph.contract.api.ts";
import { ACTIONS, defineField, isList, isRecord, isSafeLabel, isSlug, parseCapability, parseCurrency, titleCase } from "../contract/index.ts";
import type { Capability, CurrencyCode, FieldDef, FieldKind } from "../contract/index.ts";

export type IssueCode =
  | "bad-shape" | "unknown-key" | "unsafe-text" | "float-money" | "unsupported-kind" | "unknown-entity" | "unknown-field"
  | "unknown-organ" | "unknown-capability" | "role-name-capability" | "write-missing-capability" | "write-not-idempotent"
  | "missing-binding" | "wrong-kind" | "missing-part" | "duplicate-id" | "bad-data";

export interface Issue {
  readonly code: IssueCode;
  readonly path: string;
  readonly message: string;
}

export class ScreenSpecError extends Error {
  override readonly name = "ScreenSpecError";
  readonly issues: readonly Issue[];
  constructor(issues: readonly Issue[]) {
    super(`spec rejected (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n${issues.map((i) => `  [${i.code}] ${i.path}: ${
      i.message}`).join("\n")}`);
    this.issues = issues;
  }
}

/** Collects issues while parsing; `done()` throws when there are any. */
export class Issues {
  readonly list: Issue[] = [];
  add(code: IssueCode, path: string, message: string): void {
    this.list.push({ code, path, message });
  }
  done(): void {
    if (this.list.length > 0) throw new ScreenSpecError(this.list);
  }
}

/** A Bedrock EDG v2 entity as the UI sees it: secret fields are dropped, labels come from field names. */
export interface EdgEntity {
  readonly id: string;
  readonly label: string;
  readonly fields: readonly FieldDef[];
}

/** The UI view of a Bedrock EDG v2 graph (siso-ecosystem/packages/edg/spec.ts). */
export interface Edg {
  readonly name: string;
  /** The implicit tenant column; it is never a screen field. */
  readonly tenant: string;
  /** `entity:action` for every action some tier is allowed by an `allow` rule. */
  readonly capabilities: readonly Capability[];
  readonly entities: Readonly<Record<string, EdgEntity>>;
}

export interface ActionSpec {
  readonly id: string;
  readonly label: string;
  readonly kind: "read" | "write";
  readonly capability: string | null;
  readonly idempotent: boolean;
  readonly reversibility: string;
}

export interface MetricSpec {
  readonly field: string;
  readonly label: string;
  readonly floor: bigint | null;
  readonly better: "higher" | "lower";
  readonly alertBp: bigint;
}

export interface ScreenSpec {
  readonly id: string;
  readonly title: string;
  readonly organ: string;
  readonly entity: string;
  readonly capability: string;
  readonly columns: readonly string[];
  readonly sections: readonly { readonly id: string; readonly title: string; readonly fields: readonly string[] }[];
  readonly editable: readonly string[];
  readonly bind: Readonly<Record<string, string>>;
  readonly metrics: readonly MetricSpec[];
  readonly relations: readonly { readonly id: string; readonly label: string; readonly entity: string; readonly via: string;
    readonly columns: readonly string[] }[];
  readonly actions: readonly ActionSpec[];
  readonly escapeSlots: readonly { readonly id: string; readonly region: "header" | "aside" | "footer"; readonly component: string;
    readonly note: string }[];
}

const MONEY_NAME = /(amount|price|total|cost|fee|balance|money|payout|revenue|salary|wage|budget|deposit|refund|invoice|subtotal|tax|tip)/i;
const PASCAL = /^[A-Z][A-Za-z0-9]{0,40}$/;

function strictKeys(v: Readonly<Record<string, unknown>>, allowed: Iterable<string>, path: string, issues: Issues): void {
  const known = [...allowed];
  for (const k of Object.keys(v)) if (!known.includes(k)) issues.add("unknown-key", `${path}.${k}`, `unknown key "${k}" (allowed: ${known.join(", ")})`);
}

function text(v: unknown, path: string, issues: Issues, fallback: string): string {
  if (v === undefined) return fallback;
  if (typeof v !== "string") { issues.add("bad-shape", path, "expected a string"); return fallback; }
  if (!isSafeLabel(v)) { issues.add("unsafe-text", path, "markup, script, handlers or control characters are not allowed in labels"); return fallback; }
  return v;
}

function slug(v: unknown, path: string, issues: Issues): string {
  if (!isSlug(v) && !(typeof v === "string" && /^[a-z][A-Za-z0-9]{0,62}$/.test(v))) { issues.add("bad-shape", path,
    "expected an identifier (lowercase start, letters/digits/dashes)"); return "invalid"; }
  return v;
}

function strings(v: unknown, path: string, issues: Issues): string[] {
  if (v === undefined) return [];
  if (!isList(v) || !v.every((x) => typeof x === "string")) { issues.add("bad-shape", path, "expected an array of strings"); return []; }
  return v.filter((x): x is string => typeof x === "string");
}

function bigintOf(v: unknown): bigint | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d{1,30}$/.test(v)) return BigInt(v);
  return null;
}

// ---- Bedrock EDG v2: the words come from Bedrock's own reader (packages/edg/spec.ts, a copy its releases keep up to date), and that
// reader has the last word in parseEdg. What is checked here names every mistake at once, and holds what only a screen needs. ----
const IDENT = /^[a-z_][a-z0-9_]{0,47}$/;
const ENTITY = /^[a-z][a-z0-9_]{0,31}$/;
const ENUM_VALUE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

interface RawField { readonly name: string; readonly type: string; readonly tag: string; readonly opts: ReadonlyMap<string, string> }

function rawField(name: string, dsl: unknown, path: string, issues: Issues): RawField | null {
  if (!IDENT.test(name)) issues.add("bad-shape", path, "field names are lowercase snake_case SQL identifiers");
  if (typeof dsl !== "string") { issues.add("bad-shape", path, "expected a field DSL string: \"<type> <tag> [options]\""); return null; }
  const [type = "", tag = "", ...rest] = dsl.trim().split(/\s+/);
  if (!FIELD_TYPES.some((t) => t === type)) { issues.add("unsupported-kind", path, `type must be one of ${FIELD_TYPES.join("|")}`); return null; }
  if (!SENSITIVITIES.some((t) => t === tag)) { issues.add("bad-shape", path, `sensitivity must be one of ${SENSITIVITIES.join("|")}`); return null; }
  const opts = new Map<string, string>();
  for (const tok of rest) {
    const [key = "", val = ""] = tok.split(/=(.*)/s);
    if (!FIELD_OPTIONS.some((k) => k === key)) issues.add("unknown-key", path, `unknown field option "${tok}"`);
    opts.set(key, val);
  }
  const o = (k: string): boolean => opts.has(k);
  if (o("required") && o("nullable")) issues.add("bad-shape", path, "cannot be both required and nullable");
  if (o("generated") && type !== "uuid" && type !== "timestamptz") issues.add("bad-shape", path, "only uuid and timestamptz fields can be generated");
  if (!o("required") && !o("nullable") && !o("generated") && !o("default")) issues.add("bad-shape", path, "an optional NOT NULL field needs default=...");
  if (o("ref") && (type !== "uuid" || o("generated"))) issues.add("bad-shape", path, "ref needs a non-generated uuid field");
  for (const k of ["min", "max"]) if (o(k) && !/^-?\d{1,15}$/.test(opts.get(k) ?? "")) issues.add(tag === "minor_money" ? "float-money" : "bad-shape",
    `${path}.${k}`, "min/max must be integers (minor units for money)");
  return { name, type, tag, opts };
}

function toFieldDef(f: RawField, currency: string | undefined, primaryKey: string, path: string, issues: Issues): FieldDef | null {
  const opt = (k: string): string | undefined => f.opts.get(k);
  const big = (k: string): bigint | null => { const v = opt(k); return v !== undefined && /^-?\d{1,15}$/.test(v) ? BigInt(v) : null; };
  const money = f.tag === "minor_money" || MONEY_NAME.test(f.name);
  if (f.type === "float") {
    issues.add(money ? "float-money" : "unsupported-kind", path,
      money ? "money is bigint minor_money (integer minor units), never float" : "float is not rendered; use int (scaled integers)");
    return null;
  }
  const values = (opt("values") ?? "").split("|").filter((v) => v !== "");
  for (const [i, v] of values.entries()) if (!ENUM_VALUE.test(v)) issues.add("unsafe-text", `${path}.values[${i}]`, "unsafe enum value");
  if (f.type === "enum" && values.length === 0) issues.add("bad-shape", path, "enum needs values=a|b");
  let kind: FieldKind;
  let cur: CurrencyCode | null = null;
  if (f.tag === "minor_money" && (f.type === "bigint" || f.type === "int")) {
    kind = "money_minor";
    try { cur = parseCurrency(currency); } catch { issues.add("bad-shape", path,
      "minor_money needs a \"currency\" text field with default=<ISO 4217> in this entity or the graph"); }
  } else if (f.type === "text" && MONEY_NAME.test(f.name)) {
    issues.add("float-money", path, `"${f.name}" looks like money; declare it as "bigint minor_money"`);
    return null;
  } else {
    const KINDS: Readonly<Record<string, FieldKind>> = { uuid: opt("ref") === undefined ? "string" : "ref", text: "string", int: "int", bigint: "int",
      bool: "boolean", timestamptz: "date", enum: "enum" };
    kind = KINDS[f.type] ?? "string";
  }
  const maxText = f.type === "text" ? Number(opt("max") ?? "0") : 0;
  const unit = kind !== "int" ? "count" : f.name.endsWith("_bp") ? "bp" : f.name.endsWith("_minutes") ? "minutes" : "count";
  return defineField(f.name, kind, {
    // the figure carries its unit ("62%", "14 min"), so the name does not say it again
    ...(unit === "count" ? {} : { label: titleCase(f.name.replace(/_(bp|minutes)$/, "")) }),
    required: f.opts.has("required") || f.name === primaryKey,
    currency: cur,
    values,
    ref: opt("ref") ?? null,
    unit,
    format: kind !== "string" ? "text" : /email/.test(f.name) ? "email" : maxText > 160 ? "long" : "text",
    min: f.type === "text" ? null : big("min"),
    max: f.type === "text" ? null : big("max"),
    maxLength: maxText > 0 ? maxText : null,
  });
}

/** Bedrock's own answer to a graph this file found nothing wrong with: what it refuses, no screen is made from. */
function askBedrock(raw: unknown, issues: Issues): void {
  try { parseGraph(raw); } catch (e) {
    if (!(e instanceof EdgSpecError)) throw e;
    issues.add("bad-shape", "edg", e.message);
  }
}

/** Parses a Bedrock EDG v2 graph into the UI view. Throws ScreenSpecError listing every issue found. */
export function parseEdg(raw: unknown): Edg {
  const issues = new Issues();
  const empty: Edg = { name: "", tenant: "", capabilities: [], entities: {} };
  if (!isRecord(raw)) { issues.add("bad-shape", "edg", "expected an object"); issues.done(); return empty; }
  strictKeys(raw, GRAPH_KEYS, "edg", issues);
  if (raw["edg"] !== 2) issues.add("bad-shape", "edg.edg", "edg must be 2 (Bedrock EDG v2)");
  const name = typeof raw["name"] === "string" && /^[a-z][a-z0-9-]{0,23}$/.test(raw["name"]) ? raw["name"] : (issues.add("bad-shape", "edg.name",
    "kebab-case, at most 24 characters"), "");
  for (const k of ["schema", "tenant"]) if (typeof raw[k] !== "string" || !IDENT.test(raw[k])) issues.add("bad-shape",
    `edg.${k}`, "expected a lowercase SQL identifier");
  const tenant = typeof raw["tenant"] === "string" ? raw["tenant"] : "";
  for (const k of ["idempotency", "audit", "cursorPagination"]) if (typeof raw[k] !== "boolean") issues.add("bad-shape", `edg.${k}`, "must be true|false");
  if (raw["idempotency"] === false) issues.add("write-not-idempotent", "edg.idempotency",
    "every write carries an Idempotency-Key; idempotency must be true");
  const ps = raw["pageSize"];
  if (ps !== undefined && !(typeof ps === "number" && Number.isSafeInteger(ps) && ps >= 1 && ps <= 500)) issues.add("bad-shape", "edg.pageSize",
    "pageSize must be 1..500");
  const tiersRaw = raw["tiers"];
  const tiers = new Set(isRecord(tiersRaw) ? Object.keys(tiersRaw) : []);
  if (!isRecord(tiersRaw) || tiers.size === 0) issues.add("bad-shape", "edg.tiers", "declare at least one tier");
  else for (const [t, v] of Object.entries(tiersRaw)) if (!IDENT.test(t) || !["", "privileged",
    "anonymous"].includes(String(v).trim())) issues.add("bad-shape", `edg.tiers.${t}`, "tier flag is \"\", \"privileged\" or \"anonymous\"");
  const capabilities = new Set<Capability>();
  const entities: Record<string, EdgEntity> = {};
  const rawEntities = raw["entities"];
  if (!isRecord(rawEntities) || Object.keys(rawEntities).length === 0) { issues.add("bad-shape", "edg.entities", "expected 1..32 entities"); issues.done();
    return empty; }
  const currencyOf = (e: unknown): string | undefined => {
    const f = isRecord(e) && isRecord(e["fields"]) ? e["fields"]["currency"] : undefined;
    return typeof f === "string" ? /\bdefault=([A-Z]{3})\b/.exec(f)?.[1] : undefined;
  };
  /** An entity's own `currency` default wins; otherwise the graph's (Bedrock keeps currency in a text field). */
  const graphCurrency = Object.values(rawEntities).map(currencyOf).find((c) => c !== undefined);
  for (const [id, ent] of Object.entries(rawEntities)) {
    const path = `edg.entities.${id}`;
    if (!ENTITY.test(id)) issues.add("bad-shape", path, "entity names are lowercase snake_case, at most 32 characters");
    if (!isRecord(ent) || !isRecord(ent["fields"])) { issues.add("bad-shape", path, "expected { path, table, primaryKey, fields, scopes, rules }");
      continue; }
    strictKeys(ent, ENTITY_KEYS, path, issues);
    if (typeof ent["path"] !== "string" || !/^\/[a-z][a-z0-9-]*$/.test(ent["path"])) issues.add("bad-shape", `${path}.path`, "path must look like /things");
    if (typeof ent["table"] !== "string" || !IDENT.test(ent["table"])) issues.add("bad-shape", `${path}.table`, "expected a lowercase SQL identifier");
    if (!isRecord(ent["scopes"])) issues.add("bad-shape", `${path}.scopes`, "expected an object of scope strings");
    const primaryKey = typeof ent["primaryKey"] === "string" ? ent["primaryKey"] : "";
    const fields = Object.entries(ent["fields"]).map(([k, dsl]) => rawField(k, dsl, `${path}.fields.${
      k}`, issues)).filter((f): f is RawField => f !== null);
    const pk = fields.find((f) => f.name === primaryKey);
    if (primaryKey !== "id" || pk === undefined || pk.type !== "uuid" || !pk.opts.has("generated")) issues.add("bad-shape",
      `${path}.primaryKey`, "primaryKey must be \"id\", a generated uuid field");
    if (fields.some((f) => f.name === tenant)) issues.add("bad-shape", `${path}.fields.${
      tenant}`, "the tenant column is implicit; do not list it in fields");
    const currency = currencyOf(ent) ?? graphCurrency;
    const defs = fields.filter((f) => f.tag !== "secret").map((f) => toFieldDef(f, currency, primaryKey, `${path}.fields.${
      f.name}`, issues)).filter((f): f is FieldDef => f !== null);
    entities[id] = { id, label: titleCase(id), fields: defs };
    const rules = ent["rules"];
    if (!isList(rules) || !rules.every((r) => typeof r === "string")) { issues.add("bad-shape",
      `${path}.rules`, "rules must be an array of strings"); continue; }
    for (const [i, r] of rules.entries()) {
      const [kind = "", tier = "", acts = ""] = r.trim().split(/\s+/);
      const actions = acts === "*" ? ACTIONS : acts.split(",");
      if ((kind !== "allow" && kind !== "forbid") || !tiers.has(tier) || !actions.every((a) => ACTIONS.some((x) => x === a))) {
        issues.add("role-name-capability", `${path}.rules[${
          i}]`, "a rule is \"allow|forbid <declared tier> <list,get,create,update,delete|*> <fields|*> [@scope]\"");
      } else if (kind === "allow") for (const a of actions) capabilities.add(parseCapability(`${id}:${a}`));
    }
  }
  for (const ent of Object.values(entities)) {
    for (const f of ent.fields) if (f.ref !== null && (entities[f.ref] === undefined || f.ref === ent.id)) issues.add("unknown-entity",
      `edg.entities.${ent.id}.fields.${f.key}`, `ref=${f.ref} is not another entity of this graph`);
  }
  if (issues.list.length === 0) askBedrock(raw, issues);
  issues.done();
  return { name, tenant, capabilities: [...capabilities].toSorted(), entities };
}

const SCREEN_KEYS = ["$schema", "id", "title", "organ", "entity", "capability", "columns", "sections", "editable", "bind", "metrics", "relations",
  "actions", "escapeSlots"] as const;

/** Parses a ScreenSpec's shape and text safety. Semantic checks against the EDG live in validate.core.ts. */
export function parseScreenSpec(raw: unknown, issues: Issues = new Issues()): ScreenSpec {
  const fallback: ScreenSpec = { id: "invalid", title: "", organ: "", entity: "", capability: "", columns: [], sections: [], editable: [], bind: {},
    metrics: [], relations: [], actions: [], escapeSlots: [] };
  if (!isRecord(raw)) { issues.add("bad-shape", "screen", "expected an object"); issues.done(); return fallback; }
  strictKeys(raw, SCREEN_KEYS, "screen", issues);
  const req = (k: string): string => {
    const v = raw[k];
    if (typeof v !== "string") { issues.add("bad-shape", `screen.${k}`, "required string"); return ""; }
    return v;
  };
  const id = slug(raw["id"], "screen.id", issues);
  const sectionsRaw = raw["sections"];
  const sections = sectionsRaw === undefined ? [] : isList(sectionsRaw) ? sectionsRaw.map((s, i) => {
    const p = `screen.sections[${i}]`;
    if (!isRecord(s)) { issues.add("bad-shape", p, "expected { id, title, fields }"); return { id: "invalid", title: "", fields: [] }; }
    strictKeys(s, ["id", "title", "fields"], p, issues);
    return { id: slug(s["id"], `${p}.id`, issues), title: text(s["title"], `${p}.title`, issues, ""), fields: strings(s["fields"], `${p}.fields`, issues) };
  }) : (issues.add("bad-shape", "screen.sections", "expected an array"), []);
  const bindRaw = raw["bind"];
  const bind: Record<string, string> = {};
  if (bindRaw !== undefined) {
    if (!isRecord(bindRaw)) issues.add("bad-shape", "screen.bind", "expected { role: field }");
    else for (const [role, f] of Object.entries(bindRaw)) if (typeof f === "string") bind[role] = f; else issues.add("bad-shape",
      `screen.bind.${role}`, "expected a field name");
  }
  const metricsRaw = raw["metrics"];
  const metrics: MetricSpec[] = [];
  if (metricsRaw !== undefined) {
    if (!isList(metricsRaw)) issues.add("bad-shape", "screen.metrics", "expected an array");
    else for (const [i, m] of metricsRaw.entries()) {
      const p = `screen.metrics[${i}]`;
      if (!isRecord(m) || typeof m["field"] !== "string") { issues.add("bad-shape", p, "expected { field, label, floor?, better, alertBp? }"); continue; }
      strictKeys(m, ["field", "label", "floor", "better", "alertBp"], p, issues);
      const floor = m["floor"] === undefined ? null : bigintOf(m["floor"]);
      if (m["floor"] !== undefined && floor === null) issues.add("float-money",
        `${p}.floor`, "floors are integers in the field's unit (minor units for money), never floats");
      const alert = m["alertBp"] === undefined ? 0n : bigintOf(m["alertBp"]);
      if (alert === null) issues.add("bad-shape", `${p}.alertBp`, "alertBp is an integer number of basis points");
      metrics.push({ field: m["field"], label: text(m["label"],
        `${p}.label`, issues, titleCase(m["field"])), floor, better: m["better"] === "lower" ? "lower" : "higher", alertBp: alert ?? 0n });
    }
  }
  const relationsRaw = raw["relations"];
  const relations = relationsRaw === undefined ? [] : isList(relationsRaw) ? relationsRaw.map((r, i) => {
    const p = `screen.relations[${i}]`;
    if (!isRecord(r)) { issues.add("bad-shape", p, "expected { id, label, entity, via, columns }"); return { id: "invalid", label: "", entity: "", via: "",
      columns: [] }; }
    strictKeys(r, ["id", "label", "entity", "via", "columns"], p, issues);
    return {
      id: slug(r["id"], `${p}.id`, issues), label: text(r["label"], `${p}.label`, issues, ""),
      entity: typeof r["entity"] === "string" ? r["entity"] : "", via: typeof r["via"] === "string" ? r["via"] : "",
      columns: strings(r["columns"], `${p}.columns`, issues),
    };
  }) : (issues.add("bad-shape", "screen.relations", "expected an array"), []);
  const actionsRaw = raw["actions"];
  const actions: ActionSpec[] = [];
  if (actionsRaw !== undefined) {
    if (!isList(actionsRaw)) issues.add("bad-shape", "screen.actions", "expected an array");
    else for (const [i, a] of actionsRaw.entries()) {
      const p = `screen.actions[${i}]`;
      if (!isRecord(a)) { issues.add("bad-shape", p, "expected an action object"); continue; }
      strictKeys(a, ["id", "label", "kind", "capability", "idempotent", "reversibility"], p, issues);
      const kind = a["kind"] === "write" ? "write" : a["kind"] === "read" ? "read" : null;
      if (kind === null) issues.add("bad-shape", `${p}.kind`, "kind must be read|write");
      actions.push({
        id: slug(a["id"], `${p}.id`, issues),
        label: text(a["label"], `${p}.label`, issues, ""),
        kind: kind ?? "write",
        capability: typeof a["capability"] === "string" ? a["capability"] : null,
        idempotent: a["idempotent"] === true,
        reversibility: typeof a["reversibility"] === "string" ? a["reversibility"] : "reversible",
      });
    }
  }
  const slotsRaw = raw["escapeSlots"];
  const escapeSlots: ScreenSpec["escapeSlots"][number][] = [];
  if (slotsRaw !== undefined) {
    if (!isList(slotsRaw)) issues.add("bad-shape", "screen.escapeSlots", "expected an array");
    else for (const [i, s] of slotsRaw.entries()) {
      const p = `screen.escapeSlots[${i}]`;
      if (!isRecord(s)) { issues.add("bad-shape", p, "expected { id, region, component, note }"); continue; }
      strictKeys(s, ["id", "region", "component", "note"], p, issues);
      const region = s["region"] === "header" || s["region"] === "aside" || s["region"] === "footer" ? s["region"] : null;
      if (region === null) issues.add("bad-shape", `${p}.region`, "region must be header|aside|footer");
      const component = typeof s["component"] === "string" && PASCAL.test(s["component"]) ? s["component"] : (issues.add("unsafe-text",
        `${p}.component`, "component must be a PascalCase identifier"), "Slot");
      escapeSlots.push({ id: slug(s["id"], `${p}.id`, issues), region: region ?? "aside", component, note: text(s["note"], `${p}.note`, issues, "") });
    }
  }
  return {
    id,
    title: raw["title"] === undefined ? (issues.add("bad-shape", "screen.title", "required string"), "") : text(raw["title"], "screen.title", issues, ""),
    organ: req("organ"),
    entity: req("entity"),
    capability: req("capability"),
    columns: strings(raw["columns"], "screen.columns", issues),
    sections,
    editable: strings(raw["editable"], "screen.editable", issues),
    bind,
    metrics,
    relations,
    actions,
    escapeSlots,
  };
}
