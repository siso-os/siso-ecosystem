// EDG v2 spec: JSON graph of entities sharing schema, tenant column, and tiers; strict identifier checks (security -> prover.ts).
export const SENSITIVITIES = ["public", "internal", "pii", "secret", "minor_money"] as const;
export type Sensitivity = (typeof SENSITIVITIES)[number];
export const ACTIONS = ["list", "get", "create", "update", "delete"] as const;
export type Action = (typeof ACTIONS)[number];
const READ_ACTIONS: ReadonlySet<Action> = new Set(["list", "get"]);
export const WRITE_ACTIONS: readonly Action[] = ["create", "update", "delete"];
export const FIELD_TYPES = ["uuid", "text", "int", "bigint", "bool", "timestamptz", "enum", "float"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
/** Every word a field may carry after its type and tag. */
export const FIELD_OPTIONS = ["required", "nullable", "generated", "unique", "once", "max", "min", "values", "final", "default", "ref"] as const;
const CLAIMS = ["tenant_id", "subject_id", "team_id", "assigned_ids"] as const;
export type Claim = (typeof CLAIMS)[number];
export type Scalar = string | number | boolean | null;
export interface FieldSpec {
  readonly name: string; readonly type: FieldType; readonly tag: Sensitivity;
  readonly required: boolean; readonly nullable: boolean; readonly generated: boolean; readonly unique?: boolean;
  /** Written when the row is made and never again: no tier may update it, and nobody may delete the row. */
  readonly once?: boolean;
  /** A row whose field holds one of these is finished: nobody may change or delete it. Before that it is open, like any other. */
  readonly final?: readonly string[];
  readonly max?: number; readonly min?: number; readonly values?: readonly string[]; readonly default?: Scalar; readonly ref?: string;
}
export interface ScopeSpec {
  readonly name: string; readonly column?: string; readonly op?: "eq" | "in" | "flag";
  readonly claim?: Claim; readonly flag?: boolean; readonly subject: boolean;
}
export interface TierSpec { readonly name: string; readonly privileged: boolean; readonly anonymous: boolean }
export interface RuleSpec {
  readonly index: number; readonly source: string; readonly kind: "allow" | "forbid";
  readonly tier: string; readonly actions: readonly Action[]; readonly fields: readonly string[] | "*"; readonly scope?: string;
}
export interface RelationSpec {
  readonly field: string; readonly parent: string; readonly parentTable: string; readonly parentKey: string; readonly nullable: boolean;
}
export interface Spec {
  readonly name: string; readonly entity: string; readonly path: string; readonly table: string; readonly short: string;
  readonly schema: string; readonly primaryKey: string; readonly tenant: string;
  readonly fields: readonly FieldSpec[]; readonly scopes: readonly ScopeSpec[]; readonly tiers: readonly TierSpec[];
  readonly rules: readonly RuleSpec[]; readonly relations: readonly RelationSpec[];
  readonly referenced: boolean; readonly idempotency: boolean; readonly audit: boolean; readonly cursorPagination: boolean; readonly pageSize: number;
}
export interface Graph {
  readonly name: string; readonly ident: string; readonly schema: string; readonly tenant: string;
  readonly tiers: readonly TierSpec[]; readonly entities: readonly Spec[];
}
export class EdgSpecError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; this.name = "EdgSpecError"; }
}

const IDENT = /^[a-z_][a-z0-9_]{0,47}$/;
const RESERVED = new Set([
  "all", "and", "any", "as", "asc", "between", "case", "check", "column", "constraint", "create", "default", "delete",
  "desc", "distinct", "do", "else", "end", "false", "for", "from", "grant", "group", "having", "in", "insert", "into",
  "is", "join", "limit", "not", "null", "offset", "on", "or", "order", "primary", "references", "select", "table",
  "then", "to", "true", "union", "unique", "update", "user", "using", "when", "where", "with", "parent",
]);
const MAX_ENTITIES = 32;

function ident(value: unknown, what: string): string {
  if (typeof value !== "string" || !IDENT.test(value) || RESERVED.has(value)) {
    throw new EdgSpecError("EDG_BAD_IDENT", `${what} ${JSON.stringify(value)} must be a lowercase SQL identifier, not a reserved word`);
  }
  return value;
}

/** Entity names never reach SQL as identifiers (tables do), so SQL reserved words like "order" are fine. */
function entityName(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(value)) {
    throw new EdgSpecError("EDG_BAD_IDENT", `${what} ${JSON.stringify(value)} must be lowercase snake_case, at most 32 characters`);
  }
  return value;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], what: string): T {
  const hit = allowed.find((a) => a === value);
  if (hit === undefined) throw new EdgSpecError("EDG_BAD_VALUE", `${what} ${JSON.stringify(value)} must be one of ${allowed.join(", ")}`);
  return hit;
}

function int(value: string, what: string): number {
  if (!/^-?\d{1,15}$/.test(value)) throw new EdgSpecError("EDG_BAD_VALUE", `${what} ${JSON.stringify(value)} must be an integer`);
  return Number(value);
}

export function isObject(v: unknown): v is { readonly [key: string]: unknown } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringMap(v: unknown, what: string): ReadonlyArray<readonly [string, string]> {
  if (!isObject(v)) throw new EdgSpecError("EDG_SHAPE", `${what} must be an object of strings`);
  return Object.entries(v).map(([k, val]) => {
    if (typeof val !== "string") throw new EdgSpecError("EDG_SHAPE", `${what}.${k} must be a string`);
    return [k, val] as const;
  });
}

function parseDefault(raw: string, type: FieldType, field: string): Scalar {
  if (raw === "null") return null;
  switch (type) {
    case "int": case "bigint": return int(raw, `default of ${field}`);
    case "float": {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new EdgSpecError("EDG_BAD_VALUE", `default of ${field} must be a number`);
      return n;
    }
    case "bool":
      if (raw !== "true" && raw !== "false") throw new EdgSpecError("EDG_BAD_VALUE", `default of ${field} must be true|false`);
      return raw === "true";
    default:
      if (!/^[A-Za-z0-9_.:-]{0,64}$/.test(raw)) throw new EdgSpecError("EDG_BAD_VALUE", `default of ${field} has unsafe characters`);
      return raw;
  }
}

interface FieldOpts {
  required: boolean; nullable: boolean; generated: boolean; unique?: boolean; once?: boolean;
  max?: number; min?: number; values?: string[]; final?: string[]; def?: Scalar; ref?: string;
}

function fieldOptions(name: string, type: FieldType, rest: readonly string[]): FieldOpts {
  const o: FieldOpts = { required: false, nullable: false, generated: false };
  for (const tok of rest) {
    const eq = tok.indexOf("=");
    const key = eq < 0 ? tok : tok.slice(0, eq);
    const val = eq < 0 ? "" : tok.slice(eq + 1);
    const option = FIELD_OPTIONS.find((k) => k === key);
    if (option === undefined) throw new EdgSpecError("EDG_BAD_VALUE", `unknown field option ${JSON.stringify(tok)} on ${name}`);
    switch (option) {
      case "required": o.required = true; break;
      case "nullable": o.nullable = true; break;
      case "generated": o.generated = true; break;
      case "unique": o.unique = true; break;
      case "once": o.once = true; break;
      case "max": o.max = int(val, `max of ${name}`); break;
      case "min": o.min = int(val, `min of ${name}`); break;
      case "values": o.values = val.split("|").map((v) => {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(v)) throw new EdgSpecError("EDG_BAD_VALUE", `enum value ${JSON.stringify(v)} of ${name}`);
        return v;
      }); break;
      case "final": o.final = val.split("|"); break;
      case "default": o.def = parseDefault(val, type, name); break;
      case "ref": o.ref = entityName(val, `ref of ${name}`); break;
      default: option satisfies never;
    }
  }
  return o;
}

function parseField(name: string, dsl: string): FieldSpec {
  ident(name, "field");
  const [rawType = "", rawTag = "", ...rest] = dsl.trim().split(/\s+/);
  const type = oneOf(rawType, FIELD_TYPES, `type of ${name}`);
  const tag = oneOf(rawTag, SENSITIVITIES, `sensitivity of ${name}`);
  const o = fieldOptions(name, type, rest);
  if (o.required && o.nullable) throw new EdgSpecError("EDG_FIELD", `${name} cannot be both required and nullable`);
  if (o.generated && !(type === "uuid" || type === "timestamptz")) {
    throw new EdgSpecError("EDG_FIELD", `${name}: only uuid and timestamptz fields can be generated`);
  }
  if (type === "enum" && (o.values === undefined || o.values.length === 0)) throw new EdgSpecError("EDG_FIELD", `${name}: enum needs values=a|b`);
  if (!o.required && !o.nullable && !o.generated && o.def === undefined) {
    throw new EdgSpecError("EDG_FIELD", `${name}: an optional NOT NULL field needs default=...`);
  }
  if (type === "enum" && o.def !== undefined && o.def !== null && !(o.values ?? []).includes(String(o.def))) {
    throw new EdgSpecError("EDG_FIELD", `${name}: default ${String(o.def)} is not one of its values`);
  }
  if (o.final !== undefined) {
    const stray = o.final.find((v) => !(o.values ?? []).includes(v));
    if (stray !== undefined) throw new EdgSpecError("EDG_FIELD", `${name}: final ${JSON.stringify(stray)} is not one of its values`);
    if (o.nullable) throw new EdgSpecError("EDG_FIELD", `${name}: a field with a final value cannot be empty`);
    if (o.final.includes(String(o.def))) {
      throw new EdgSpecError("EDG_FIELD", `${name}: a new row would be finished already, its default ${String(o.def)} is final`);
    }
  }
  if (o.ref !== undefined && (type !== "uuid" || o.generated)) throw new EdgSpecError("EDG_FIELD", `${name}: ref needs a non-generated uuid field`);
  return {
    name, type, tag, required: o.required, nullable: o.nullable, generated: o.generated,
    ...(o.unique ? { unique: true } : {}),
    ...(o.once ? { once: true } : {}),
    ...(o.max === undefined ? {} : { max: o.max }),
    ...(o.min === undefined ? {} : { min: o.min }),
    ...(o.values === undefined ? {} : { values: o.values }),
    ...(o.final === undefined ? {} : { final: o.final }),
    ...(o.def === undefined ? {} : { default: o.def }),
    ...(o.ref === undefined ? {} : { ref: o.ref }),
  };
}

function parseScope(name: string, dsl: string, fields: ReadonlySet<string>): ScopeSpec {
  ident(name, "scope");
  const text = dsl.trim();
  if (text === "") return { name, subject: false };
  const m = /^([a-z_][a-z0-9_]*)\s+(=|in)\s+(claim:([a-z_]+)|true|false)$/.exec(text);
  if (m === null) throw new EdgSpecError("EDG_SCOPE", `scope ${name}: cannot parse ${JSON.stringify(dsl)}`);
  const [, column = "", op = "", target = "", claimName] = m;
  if (!fields.has(column)) throw new EdgSpecError("EDG_SCOPE", `scope ${name}: unknown column ${column}`);
  if (claimName === undefined) {
    if (op !== "=") throw new EdgSpecError("EDG_SCOPE", `scope ${name}: flags use =`);
    return { name, column, op: "flag", flag: target === "true", subject: false };
  }
  const claim = oneOf(claimName, CLAIMS, `claim of scope ${name}`);
  if (op === "in" && claim !== "assigned_ids") throw new EdgSpecError("EDG_SCOPE", `scope ${name}: only assigned_ids is a list claim`);
  if (op === "=" && claim === "assigned_ids") throw new EdgSpecError("EDG_SCOPE", `scope ${name}: assigned_ids needs "in"`);
  if (claim === "tenant_id") throw new EdgSpecError("EDG_SCOPE", `scope ${name}: tenant is always enforced; use ""`);
  return { name, column, op: op === "in" ? "in" : "eq", claim, subject: claim === "subject_id" };
}

function parseList(raw: string, what: string, check: (v: string) => string): readonly string[] | "*" {
  if (raw === "*") return "*";
  if (raw === "-") return [];
  const items = raw.split(",").map((v) => check(v));
  if (new Set(items).size !== items.length) throw new EdgSpecError("EDG_RULE", `${what}: duplicate entries in ${raw}`);
  return items;
}

interface RuleCtx { readonly tiers: ReadonlySet<string>; readonly scopes: ReadonlySet<string>; readonly fields: ReadonlySet<string> }

function parseRule(index: number, source: string, ctx: RuleCtx): RuleSpec {
  const toks = source.trim().split(/\s+/);
  const [kind = "", tier = "", acts = "", flds = "", scopeTok] = toks;
  const what = `rule #${index} (${source})`;
  if (kind !== "allow" && kind !== "forbid") throw new EdgSpecError("EDG_RULE", `${what}: must start with allow|forbid`);
  if (!ctx.tiers.has(tier)) throw new EdgSpecError("EDG_RULE", `${what}: unknown tier ${tier}`);
  const actionList = parseList(acts, what, (v) => oneOf(v, ACTIONS, `${what} action`));
  const actions: readonly Action[] = actionList === "*" ? ACTIONS : actionList.map((a) => oneOf(a, ACTIONS, what));
  const fields = parseList(flds, what, (v) => {
    if (!ctx.fields.has(v)) throw new EdgSpecError("EDG_RULE", `${what}: unknown field ${v}`);
    return v;
  });
  if (kind === "allow") {
    if (toks.length !== 5 || scopeTok === undefined || !scopeTok.startsWith("@")) throw new EdgSpecError("EDG_RULE", `${what}: allow needs @scope`);
    const scope = scopeTok.slice(1);
    if (!ctx.scopes.has(scope)) throw new EdgSpecError("EDG_RULE", `${what}: unknown scope ${scope}`);
    return { index, source, kind, tier, actions, fields, scope };
  }
  if (toks.length !== 4) throw new EdgSpecError("EDG_RULE", `${what}: forbid takes no scope (it applies everywhere)`);
  return { index, source, kind, tier, actions, fields };
}

function bool(input: { readonly [key: string]: unknown }, k: string): boolean {
  const v = input[k];
  if (typeof v !== "boolean") throw new EdgSpecError("EDG_SHAPE", `${k} must be true|false`);
  return v;
}

export const GRAPH_KEYS: ReadonlySet<string> = new Set([
  "edg", "name", "schema", "tenant", "tiers", "entities", "idempotency", "audit", "cursorPagination", "pageSize",
]);
export const ENTITY_KEYS: ReadonlySet<string> = new Set(["path", "table", "primaryKey", "fields", "scopes", "rules"]);

interface Shared {
  readonly name: string;
  readonly schema: string;
  readonly tenant: string;
  readonly tiers: readonly TierSpec[];
  readonly idempotency: boolean;
  readonly audit: boolean;
  readonly cursorPagination: boolean;
  readonly pageSize: number;
}

function parseEntity(entity: string, raw: unknown, sh: Shared): Spec {
  if (!isObject(raw)) throw new EdgSpecError("EDG_SHAPE", `entity ${entity} must be an object`);
  for (const k of Object.keys(raw)) if (!ENTITY_KEYS.has(k)) throw new EdgSpecError("EDG_SHAPE", `entity ${entity}: unknown key ${k}`);
  const path = typeof raw["path"] === "string" && /^\/[a-z][a-z0-9-]*$/.test(raw["path"]) ? raw["path"] : "";
  if (path === "") throw new EdgSpecError("EDG_SHAPE", `entity ${entity}: path must look like /things`);
  const short = ident(raw["table"], `table of ${entity}`);
  const fields = stringMap(raw["fields"], `${entity}.fields`).map(([k, v]) => parseField(k, v));
  const fieldNames = new Set(fields.map((f) => f.name));
  if (fieldNames.has(sh.tenant)) throw new EdgSpecError("EDG_SHAPE", `${entity}: the tenant column is implicit; do not list it in fields`);
  const primaryKey = ident(raw["primaryKey"], `primaryKey of ${entity}`);
  const pkField = fields.find((f) => f.name === primaryKey);
  if (pkField === undefined || pkField.type !== "uuid" || !pkField.generated) {
    throw new EdgSpecError("EDG_SHAPE", `${entity}: primaryKey must name a generated uuid field`);
  }
  for (const t of sh.tiers) {
    if (`${short}__${t.name}`.length > 63) throw new EdgSpecError("EDG_BAD_IDENT", `${entity}: table ${short} + tier ${t.name} exceed 63 characters`);
  }
  const scopes = stringMap(raw["scopes"], `${entity}.scopes`).map(([k, v]) => parseScope(k, v, fieldNames));
  if (!Array.isArray(raw["rules"]) || !raw["rules"].every((r): r is string => typeof r === "string")) {
    throw new EdgSpecError("EDG_SHAPE", `${entity}: rules must be an array of strings`);
  }
  const ctx: RuleCtx = { tiers: new Set(sh.tiers.map((t) => t.name)), scopes: new Set(scopes.map((s) => s.name)), fields: fieldNames };
  const rules = raw["rules"].map((r, i) => parseRule(i + 1, r, ctx));
  return {
    name: sh.name, entity, path, table: `${sh.schema}.${short}`, short, schema: sh.schema, primaryKey, tenant: sh.tenant,
    fields, scopes, tiers: sh.tiers, rules, relations: [], referenced: false,
    idempotency: sh.idempotency, audit: sh.audit, cursorPagination: sh.cursorPagination, pageSize: sh.pageSize,
  };
}

/** Resolve ref=<entity> into relations, refuse unknown/self/cyclic refs, and order parents first. */
function linkGraph(raw: readonly Spec[]): Spec[] {
  const byName = new Map(raw.map((e) => [e.entity, e] as const));
  const referenced = new Set<string>();
  const linked = raw.map((e): Spec => {
    const relations: RelationSpec[] = [];
    for (const f of e.fields) {
      if (f.ref === undefined) continue;
      const parent = byName.get(f.ref);
      if (parent === undefined) throw new EdgSpecError("EDG_RELATION", `${e.entity}.${f.name}: ref=${f.ref} is not an entity of this graph`);
      if (parent.entity === e.entity) throw new EdgSpecError("EDG_RELATION", `${e.entity}.${f.name}: self references are not supported`);
      referenced.add(parent.entity);
      relations.push({ field: f.name, parent: parent.entity, parentTable: parent.table, parentKey: parent.primaryKey, nullable: f.nullable });
    }
    return { ...e, relations };
  });
  const out: Spec[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (e: Spec, trail: readonly string[]): void => {
    const s = state.get(e.entity);
    if (s === "done") return;
    if (s === "visiting") throw new EdgSpecError("EDG_RELATION", `relation cycle: ${[...trail, e.entity].join(" -> ")}`);
    state.set(e.entity, "visiting");
    for (const r of e.relations) {
      const p = linked.find((x) => x.entity === r.parent);
      if (p !== undefined) visit(p, [...trail, e.entity]);
    }
    state.set(e.entity, "done");
    out.push({ ...e, referenced: referenced.has(e.entity) });
  };
  for (const e of linked) visit(e, []);
  return out;
}

export function parseGraph(input: unknown): Graph {
  if (!isObject(input)) throw new EdgSpecError("EDG_SHAPE", "spec must be a JSON object");
  for (const k of Object.keys(input)) if (!GRAPH_KEYS.has(k)) throw new EdgSpecError("EDG_SHAPE", `unknown top-level key ${k}`);
  if (input["edg"] !== 2) throw new EdgSpecError("EDG_SHAPE", "edg must be 2 (multi-entity graph)");
  const name = typeof input["name"] === "string" && /^[a-z][a-z0-9-]{0,23}$/.test(input["name"]) ? input["name"] : "";
  if (name === "") throw new EdgSpecError("EDG_SHAPE", "name must be kebab-case, at most 24 characters");
  const schema = ident(input["schema"], "schema");
  const tenant = ident(input["tenant"], "tenant");
  const tiers = stringMap(input["tiers"], "tiers").map(([k, v]): TierSpec => {
    if (ident(k, "tier").length > 24) throw new EdgSpecError("EDG_TIER", `tier ${k}: at most 24 characters`);
    const flag = v.trim();
    if (flag !== "" && flag !== "privileged" && flag !== "anonymous") throw new EdgSpecError("EDG_TIER", `tier ${k}: use "", "privileged" or "anonymous"`);
    return { name: k, privileged: flag === "privileged", anonymous: flag === "anonymous" };
  });
  if (tiers.length === 0) throw new EdgSpecError("EDG_TIER", "declare at least one tier");
  const pageSize = input["pageSize"] === undefined ? 50 : input["pageSize"];
  if (typeof pageSize !== "number" || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    throw new EdgSpecError("EDG_SHAPE", "pageSize must be 1..500");
  }
  const sh: Shared = {
    name, schema, tenant, tiers, pageSize,
    idempotency: bool(input, "idempotency"), audit: bool(input, "audit"), cursorPagination: bool(input, "cursorPagination"),
  };
  if (!isObject(input["entities"])) throw new EdgSpecError("EDG_SHAPE", "entities must be an object");
  const names = Object.keys(input["entities"]);
  if (names.length === 0 || names.length > MAX_ENTITIES) throw new EdgSpecError("EDG_SHAPE", `entities must hold 1..${MAX_ENTITIES} entries`);
  const raw = Object.entries(input["entities"]).map(([k, v]) => parseEntity(entityName(k, "entity"), v, sh));
  for (const key of ["path", "table"] as const) {
    const seen = new Set<string>();
    for (const e of raw) {
      if (seen.has(e[key])) throw new EdgSpecError("EDG_SHAPE", `two entities share ${key} ${e[key]}`);
      seen.add(e[key]);
    }
  }
  return { name, ident: name.replaceAll("-", "_"), schema, tenant, tiers, entities: linkGraph(raw) };
}

// ---- Grant plan: rules folded into one matrix per entity (tier x action -> fields, scopes) ----

export interface ActionGrant { readonly fields: readonly string[]; readonly scopes: readonly string[]; readonly rules: readonly number[] }
export interface TierPlan {
  readonly tier: TierSpec;
  readonly role: string;
  readonly grants: { readonly [A in Action]?: ActionGrant };
  /** Columns the tier may ever read (list/get union), declaration order. */
  readonly read: readonly string[];
  /** Scopes the tier's SELECT policy must admit: union over every granted action. */
  readonly selectScopes: readonly string[];
}
export interface Plan { readonly spec: Spec; readonly tiers: readonly TierPlan[] }
export interface GraphPlan { readonly graph: Graph; readonly entities: readonly Plan[] }

export function roleName(graph: Pick<Graph, "ident">, tier: string): string {
  return `edg_${graph.ident}_${tier}`;
}

function writableFields(spec: Spec): readonly string[] {
  return spec.fields.filter((f) => !f.generated && f.name !== spec.primaryKey && f.tag !== "secret").map((f) => f.name);
}

interface Acc { fields: Set<string>; scopes: Set<string>; rules: Set<number> }

function expand(spec: Spec, rule: RuleSpec, action: Action): readonly string[] {
  const isRead = READ_ACTIONS.has(action);
  const once = action === "update" || action === "delete" ? spec.fields.filter((f) => f.once).map((f) => f.name) : [];
  const broken = action === "delete" ? once[0] : once.find((f) => rule.fields !== "*" && rule.fields.includes(f));
  if (broken !== undefined) {
    throw new EdgSpecError("EDG_ONCE", `${spec.entity} rule #${rule.index}: ${broken} is written once, so nobody may ${action} it; add a row that corrects it`);
  }
  if (action === "delete") return [];
  if (rule.fields !== "*") return rule.fields;
  return isRead ? spec.fields.filter((f) => f.tag !== "secret").map((f) => f.name) : writableFields(spec).filter((f) => !once.includes(f));
}

function tierPlan(spec: Spec, tier: TierSpec, role: string): TierPlan {
  const order = spec.fields.map((f) => f.name);
  const sortFields = (s: ReadonlySet<string>): string[] => order.filter((f) => s.has(f));
  const sortScopes = (s: ReadonlySet<string>): string[] => spec.scopes.map((x) => x.name).filter((n) => s.has(n));
  const acc = new Map<Action, Acc>();
  for (const rule of spec.rules) {
    if (rule.tier !== tier.name || rule.kind !== "allow") continue;
    for (const action of rule.actions) {
      const g = acc.get(action) ?? { fields: new Set<string>(), scopes: new Set<string>(), rules: new Set<number>() };
      for (const f of expand(spec, rule, action)) {
        const fs = spec.fields.find((x) => x.name === f);
        if (!READ_ACTIONS.has(action) && fs !== undefined && (fs.generated || fs.name === spec.primaryKey)) {
          throw new EdgSpecError("EDG_NOT_WRITABLE", `${spec.entity} rule #${rule.index}: ${f} is generated and cannot be written`);
        }
        g.fields.add(f);
      }
      g.scopes.add(rule.scope ?? "");
      g.rules.add(rule.index);
      acc.set(action, g);
    }
  }
  for (const rule of spec.rules) {
    if (rule.tier !== tier.name || rule.kind !== "forbid") continue;
    for (const action of rule.actions) {
      const g = acc.get(action);
      if (g === undefined) continue;
      if (rule.fields === "*") { acc.delete(action); continue; }
      for (const f of rule.fields) g.fields.delete(f);
      g.rules.add(rule.index);
      if (action !== "delete" && g.fields.size === 0) acc.delete(action);
    }
  }
  const grants: { [A in Action]?: ActionGrant } = {};
  const read = new Set<string>();
  const selectScopes = new Set<string>();
  for (const action of ACTIONS) {
    const g = acc.get(action);
    if (g === undefined) continue;
    grants[action] = { fields: sortFields(g.fields), scopes: sortScopes(g.scopes), rules: [...g.rules].toSorted((a, b) => a - b) };
    if (READ_ACTIONS.has(action)) for (const f of g.fields) read.add(f);
    for (const s of g.scopes) selectScopes.add(s);
  }
  return { tier, role, grants, read: sortFields(read), selectScopes: sortScopes(selectScopes) };
}

export function buildPlan(graph: Graph): GraphPlan {
  const entities = graph.entities.map((spec): Plan => ({
    spec,
    tiers: graph.tiers.map((tier) => tierPlan(spec, tier, roleName(graph, tier.name))),
  }));
  return { graph, entities };
}
