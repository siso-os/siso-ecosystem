// Deterministic security prover: proveStatic (lattice <5ms) + proveArtifacts (read-back fail-closed).
import { ACTIONS, WRITE_ACTIONS, isObject } from "./spec.ts";
import type { Action, FieldSpec, GraphPlan, Plan, RelationSpec, ScopeSpec, Sensitivity, Spec, TierPlan, TierSpec } from "./spec.ts";
import {
  foreignKeyDdl, openPredicate, refPredicate, rowPredicate, scopePredicate, tenantKeyDdl, tenantPredicate, uniqueKeyDdl, viewName, writeCheck, writtenRelations,
} from "./emit-sql.ts";
import { extractSlice } from "./emit-http.ts";
export interface Counterexample {
  readonly check: string; readonly entity: string; readonly tier: string; readonly action: string;
  readonly field?: string; readonly sensitivity?: Sensitivity; readonly scope?: string; readonly evidence: string; readonly message: string;
}
export interface Proof {
  readonly ok: boolean; readonly spec: string; readonly cells: { readonly plan: number; readonly artifact: number };
  readonly checks: readonly string[]; readonly violations: readonly Counterexample[];
}
export interface Artifacts { readonly schemaSql: string; readonly policySql: string; readonly handlerSource: string }

export const CHECKS = {
  P1: "EDG-P1 read lattice (pii/internal/minor_money per tier x scope)",
  P2: "EDG-P2 secret fields never reachable",
  P3: "EDG-P3 every write requires Idempotency-Key",
  P4: "EDG-P4 every write appends app.audit_log",
  P5: "EDG-P5 tenant isolation + RLS enabled/forced + invoker views",
  P6: "EDG-P6 SQL is constant text with $1..$n named params",
  P7: "EDG-P7 money is integer minor units, never float",
  P8: "EDG-P8 anonymous tiers never write",
  P9: "EDG-P9 artifacts agree with the plan (views, grants, policies, slice)",
  P10: "EDG-P10 relations: composite tenant FK + writer can see the parent row",
} as const;

type Fail = (c: Counterexample) => void;
const MONEY_NAME = /(amount|price|cost|total|fee|payout|balance|cents|money|revenue|tip|salary|wage)/;
const TENANT_WIDE: ScopeSpec = { name: "(tenant)", subject: false };

export function mayAccess(tier: TierSpec, tag: Sensitivity, scope: ScopeSpec): boolean {
  switch (tag) {
    case "public": return true;
    case "internal": case "minor_money": return !tier.anonymous;
    case "pii": return tier.privileged || scope.subject;
    case "secret": return false;
    default: return false;
  }
}

function why(tag: Sensitivity, tier: TierSpec, scope: ScopeSpec, write: boolean): string {
  const verb = write ? "write" : "read";
  switch (tag) {
    case "secret": return `secret fields are never ${verb}able through generated code`;
    case "pii": return `non-privileged tier "${tier.name}" would ${verb} pii under scope "${scope.name}", which is not pinned to the data subject`;
    default: return `anonymous tier "${tier.name}" would ${verb} ${tag} data`;
  }
}

function collector(): { readonly fail: Fail; readonly violations: Counterexample[] } {
  const seen = new Set<string>();
  const violations: Counterexample[] = [];
  const fail: Fail = (c) => {
    const k = `${c.check}|${c.entity}|${c.tier}|${c.action}|${c.field ?? ""}|${c.scope ?? ""}|${c.message}`;
    if (!seen.has(k)) { seen.add(k); violations.push(c); }
  };
  return { fail, violations };
}

const sameSet = (a: Iterable<string>, b: Iterable<string>): boolean => [...new Set(a)].toSorted().join(",") === [...new Set(b)].toSorted().join(",");
const cols = (s: string): string[] => s.split(",").map((c) => c.trim()).filter((c) => c.length > 0);

// ======================= static half: the plan =======================

function moneyViolations(spec: Spec, fail: Fail): void {
  for (const f of spec.fields) {
    const looksMoney = f.tag === "minor_money" || (MONEY_NAME.test(f.name) && !f.name.endsWith("_bps"));
    const base = { check: CHECKS.P7, entity: spec.entity, tier: "*", action: "*", field: f.name, sensitivity: f.tag };
    if (f.tag === "minor_money" && f.type !== "bigint" && f.type !== "int") {
      fail({ ...base, evidence: `field ${f.name}: ${f.type} ${f.tag}`, message: `minor_money field ${f.name} must be bigint/int minor units, not ${f.type}` });
    } else if (looksMoney && f.type === "float") {
      fail({ ...base, evidence: `field ${f.name}: float`, message: `${f.name} looks like money but is float; use bigint minor units tagged minor_money` });
    }
  }
}

function relationPlanViolations(gp: GraphPlan, plan: Plan, tp: TierPlan, fail: Fail): void {
  const spec = plan.spec;
  for (const action of ["create", "update"] as const) {
    const g = tp.grants[action];
    if (g === undefined) continue;
    for (const rel of writtenRelations(spec, action, g)) {
      const parent = gp.entities.find((p) => p.spec.entity === rel.parent)?.tiers.find((t) => t.tier.name === tp.tier.name);
      if (parent === undefined || !parent.read.includes(rel.parentKey) || parent.selectScopes.length === 0) {
        fail({
          check: CHECKS.P10, entity: spec.entity, tier: tp.tier.name, action, field: rel.field, evidence: `ref=${rel.parent}`,
          message: `tier "${tp.tier.name}" writes ${spec.entity}.${rel.field} but cannot read ${rel.parent}.${rel.parentKey}, `
            + "so the parent check would refuse every write",
        });
      }
    }
  }
}

function planCells(gp: GraphPlan, plan: Plan, fail: Fail): number {
  const spec = plan.spec;
  let cells = 0;
  for (const tp of plan.tiers) {
    relationPlanViolations(gp, plan, tp, fail);
    for (const action of ACTIONS) {
      const g = tp.grants[action];
      const isWrite = WRITE_ACTIONS.includes(action);
      const base = { entity: spec.entity, tier: tp.tier.name, action };
      if (g !== undefined && isWrite) {
        if (tp.tier.anonymous) {
          const evidence = g.rules.map((i) => spec.rules[i - 1]?.source ?? "").join(" | ");
          fail({ ...base, check: CHECKS.P8, evidence, message: `anonymous tier "${tp.tier.name}" is granted ${action}` });
        }
        if (!spec.idempotency) fail({ ...base, check: CHECKS.P3,
          evidence: "spec.idempotency = false", message: `${action} would not require an Idempotency-Key` });
        if (!spec.audit) fail({ ...base, check: CHECKS.P4, evidence: "spec.audit = false", message: `${action} would not be audited` });
      }
      if (g !== undefined && !tp.read.includes(spec.primaryKey)) {
        fail({ ...base, check: CHECKS.P9, field: spec.primaryKey,
          evidence: "plan", message: `tier "${tp.tier.name}" may ${action} but cannot read the primary key` });
      }
      if (action === "update" && g !== undefined) {
        for (const f of g.fields) {
          if (!tp.read.includes(f)) fail({ ...base, check: CHECKS.P9, field: f,
            evidence: "plan", message: `tier "${tp.tier.name}" may update ${f} without being able to read it` });
        }
      }
      for (const field of spec.fields) {
        for (const scope of spec.scopes) {
          cells++;
          if (g === undefined || !g.scopes.includes(scope.name)) continue;
          const touches = action === "delete" ? field.name === spec.primaryKey : g.fields.includes(field.name);
          if (!touches || mayAccess(tp.tier, field.tag, scope)) continue;
          const rules = spec.rules.filter((r) => r.kind === "allow" && r.tier === tp.tier.name && r.scope === scope.name && r.actions.includes(action)
            && (r.fields === "*" || r.fields.includes(field.name)));
          fail({
            ...base, check: field.tag === "secret" ? CHECKS.P2 : CHECKS.P1, field: field.name, sensitivity: field.tag, scope: scope.name,
            evidence: rules.map((r) => `rule #${r.index}: ${r.source}`).join(" | ") || "derived scope",
            message: why(field.tag, tp.tier, scope, WRITE_ACTIONS.includes(action)),
          });
        }
      }
    }
  }
  return cells;
}

/** The plan-only lattice check: deterministic, solver-free, sub-millisecond on real graphs. */
export function proveStatic(gp: GraphPlan): Proof {
  const { fail, violations } = collector();
  let cells = 0;
  for (const plan of gp.entities) {
    moneyViolations(plan.spec, fail);
    cells += planCells(gp, plan, fail);
  }
  return { ok: violations.length === 0, spec: gp.graph.name, cells: { plan: cells, artifact: 0 }, checks: Object.values(CHECKS), violations };
}

// ======================= artifact half: policy SQL read-back =======================

interface Policy { readonly cmd: string; readonly name: string; readonly using?: string; readonly check?: string }
interface RoleFacts {
  readonly selectCols: Set<string>;
  readonly viewCols: Set<string>;
  readonly insertCols: Set<string>;
  readonly updateCols: Set<string>;
  canDelete: boolean;
  readonly policies: Policy[];
}
const emptyFacts = (): RoleFacts => ({
  selectCols: new Set(), viewCols: new Set(), insertCols: new Set(), updateCols: new Set(), canDelete: false, policies: [],
});
interface PolicyFacts {
  readonly facts: Map<string, RoleFacts>;
  readonly rlsEnabled: Set<string>;
  readonly rlsForced: Set<string>;
  readonly createdPrincipals: Set<string>;
}

function balanced(text: string, from: number): { body: string; end: number } | null {
  if (text[from] !== "(") return null;
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") { depth--; if (depth === 0) return { body: text.slice(from + 1, i), end: i + 1 }; }
  }
  return null;
}

const CREATE_ROLE = /^DO \$\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = '(\w+)'\) THEN CREATE ROLE (\w+) NOLOGIN; END IF; END \$\$;$/;

function parsePolicyLine(line: string, cmdHead: string): Policy | null {
  const m = /^CREATE POLICY (\w+) ON \S+ FOR (SELECT|INSERT|UPDATE|DELETE) TO \w+ /.exec(cmdHead);
  if (m === null) return null;
  const [head, name = "", cmd = ""] = m;
  let rest = line.slice(head.length);
  let using: string | undefined;
  let check: string | undefined;
  if (rest.startsWith("USING ")) {
    const b = balanced(rest, 6);
    if (b === null) return null;
    using = b.body;
    rest = rest.slice(b.end).replace(/^ /, "");
  }
  if (rest.startsWith("WITH CHECK ")) {
    const b = balanced(rest, 11);
    if (b === null) return null;
    check = b.body;
    rest = rest.slice(b.end);
  }
  if (rest !== ";") return null;
  return { cmd, name, ...(using === undefined ? {} : { using }), ...(check === undefined ? {} : { check }) };
}

/** Parse the emitted policy SQL back into facts per (role, table). Any statement it does not recognise fails closed. */
function parsePolicySql(gp: GraphPlan, sqlText: string, fail: Fail): PolicyFacts {
  const tables = new Map(gp.entities.map((p) => [p.spec.table, p.spec] as const));
  const pgPrincipals = new Set(gp.entities[0]?.tiers.map((t) => t.role) ?? []);
  const facts = new Map<string, RoleFacts>();
  const views = new Map<string, { table: string; cols: string[] }>();
  const out: PolicyFacts = { facts, rlsEnabled: new Set(), rlsForced: new Set(), createdPrincipals: new Set() };
  const of = (r: string, table: string): RoleFacts => {
    const k = `${r}|${table}`;
    const f = facts.get(k) ?? emptyFacts();
    facts.set(k, f);
    return f;
  };
  const bad = (line: string, message: string): void => fail({ check: CHECKS.P5, entity: "*", tier: "*", action: "*", evidence: line, message });
  for (const raw of sqlText.split("\n")) {
    const line = raw.trim();
    let m: RegExpExecArray | null;
    if (line === "" || line.startsWith("--")) continue;
    if ((m = /^ALTER TABLE (\S+) (ENABLE|FORCE) ROW LEVEL SECURITY;$/.exec(line)) !== null && tables.has(m[1] ?? "")) {
      (m[2] === "ENABLE" ? out.rlsEnabled : out.rlsForced).add(m[1] ?? "");
      continue;
    }
    if ((m = CREATE_ROLE.exec(line)) !== null) {
      if (m[1] !== m[2] || !pgPrincipals.has(m[1] ?? "")) bad(line, "creates a role that is not a declared tier");
      else out.createdPrincipals.add(m[1] ?? "");
      continue;
    }
    if ((m = /^GRANT (\w+) TO edg_app;$/.exec(line)) !== null) {
      if (!pgPrincipals.has(m[1] ?? "")) bad(line, "grants an undeclared role to edg_app");
      continue;
    }
    if ((m = /^GRANT USAGE ON SCHEMA (\w+) TO (\w+);$/.exec(line)) !== null) {
      if (m[1] !== gp.graph.schema || !pgPrincipals.has(m[2] ?? "")) bad(line, "schema usage for an unexpected schema or role");
      continue;
    }
    if ((m = /^REVOKE ALL ON (\S+) FROM (\w+);$/.exec(line)) !== null && tables.has(m[1] ?? "")) continue;
    if (/^DROP VIEW IF EXISTS [\w.]+;$/.test(line)) continue;
    if ((m = /^DROP POLICY IF EXISTS \w+ ON (\S+);$/.exec(line)) !== null && tables.has(m[1] ?? "")) continue;
    if ((m = /^GRANT (SELECT|INSERT|UPDATE) \((.+)\) ON (\S+) TO (\w+);$/.exec(line)) !== null) {
      const [, priv, list = "", target = "", r = ""] = m;
      if (!tables.has(target) || !pgPrincipals.has(r)) { bad(line, "column grant on an unexpected table or role"); continue; }
      const f = of(r, target);
      const set = priv === "SELECT" ? f.selectCols : priv === "INSERT" ? f.insertCols : f.updateCols;
      for (const c of cols(list)) set.add(c);
      continue;
    }
    if ((m = /^GRANT ([A-Z, ]+) ON (\S+) TO (\w+);$/.exec(line)) !== null) {
      const [, privs = "", target = "", r = ""] = m;
      const ps = privs.split(",").map((p) => p.trim());
      const spec = tables.get(target);
      if (spec !== undefined && pgPrincipals.has(r)) {
        // Table-wide privileges expose every column: record them so the lattice sees the leak.
        const all = [spec.tenant, ...spec.fields.map((x) => x.name)];
        const f = of(r, target);
        for (const p of ps) {
          if (p === "DELETE" || p === "ALL") f.canDelete = true;
          if (p === "SELECT" || p === "ALL") for (const c of all) f.selectCols.add(c);
          if (p === "INSERT" || p === "ALL") for (const c of all) f.insertCols.add(c);
          if (p === "UPDATE" || p === "ALL") for (const c of all) f.updateCols.add(c);
        }
        continue;
      }
      const v = views.get(target);
      if (v !== undefined && pgPrincipals.has(r) && ps.every((p) => p === "SELECT")) { for (const c of v.cols) of(r, v.table).viewCols.add(c); continue; }
      bad(line, "grant on an object the compiler did not emit");
      continue;
    }
    if ((m = /^CREATE VIEW (\S+) WITH \((.+?)\) AS SELECT (.+) FROM (\S+);$/.exec(line)) !== null) {
      const [, name = "", opts = "", list = "", from = ""] = m;
      const spec = tables.get(from);
      if (spec === undefined) { bad(line, "view reads an unexpected table"); continue; }
      if (!/security_invoker = true/.test(opts) || !/security_barrier = true/.test(opts)) {
        bad(line, "view must be security_invoker and security_barrier, or it bypasses row-level security");
      }
      views.set(name, { table: from, cols: list.trim() === "*" ? [spec.tenant, ...spec.fields.map((x) => x.name)] : cols(list) });
      continue;
    }
    if ((m = /^CREATE POLICY \w+ ON (\S+) FOR (?:SELECT|INSERT|UPDATE|DELETE) TO (\w+) /.exec(line)) !== null) {
      const [, target = "", r = ""] = m;
      const pol = parsePolicyLine(line, line);
      if (!tables.has(target) || !pgPrincipals.has(r) || pol === null) { bad(line, "policy on an unexpected table/role, or an unparseable policy"); continue; }
      of(r, target).policies.push(pol);
      continue;
    }
    bad(line, "statement not recognised by the prover (fail closed)");
  }
  return out;
}

/** Map a policy body back onto declared scopes; null when it is not a tenant-scoped predicate we emitted. */
function scopesOfPredicate(spec: Spec, body: string): ScopeSpec[] | null {
  const tenant = tenantPredicate(spec);
  if (body === tenant) return [TENANT_WIDE];
  const prefix = `${tenant} AND (`;
  if (!body.startsWith(prefix) || !body.endsWith(")")) return null;
  const out: ScopeSpec[] = [];
  for (const piece of body.slice(prefix.length, -1).split(" OR ")) {
    const hit = spec.scopes.find((s) => scopePredicate(spec, s) === piece);
    if (hit === undefined) return null;
    out.push(hit);
  }
  return out;
}

/** Strip trailing parent-visibility predicates off a WITH CHECK body. */
function splitRefs(spec: Spec, body: string): { readonly core: string; readonly refs: readonly RelationSpec[] } {
  let core = body;
  const refs: RelationSpec[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const rel of spec.relations) {
      const suffix = ` AND ${refPredicate(spec, rel)}`;
      if (core.endsWith(suffix) && !refs.includes(rel)) { core = core.slice(0, -suffix.length); refs.push(rel); changed = true; }
    }
  }
  return { core, refs };
}

function expectedPolicies(spec: Spec, tp: TierPlan): Map<string, { using?: string; check?: string }> {
  const m = new Map<string, { using?: string; check?: string }>();
  if (tp.selectScopes.length > 0 && tp.read.length > 0) m.set("SELECT", { using: rowPredicate(spec, tp.selectScopes) });
  const { create, update, delete: del } = tp.grants;
  if (create !== undefined) m.set("INSERT", { check: writeCheck(spec, "create", create) });
  if (update !== undefined) m.set("UPDATE", { using: rowPredicate(spec, update.scopes) + openPredicate(spec), check: writeCheck(spec, "update", update) });
  if (del !== undefined) m.set("DELETE", { using: rowPredicate(spec, del.scopes) + openPredicate(spec) });
  return m;
}

function checkRoleFacts(spec: Spec, tp: TierPlan, facts: RoleFacts, fail: Fail): number {
  const base = { entity: spec.entity, tier: tp.tier.name };
  const fieldOf = (n: string): FieldSpec | undefined => spec.fields.find((f) => f.name === n);
  const selectScopes: ScopeSpec[] = [];
  let cells = 0;
  for (const pol of facts.policies) {
    for (const [kind, body] of [["using", pol.using], ["check", pol.check]] as const) {
      if (body === undefined) continue;
      const open = pol.cmd === "UPDATE" || pol.cmd === "DELETE" ? openPredicate(spec) : "";
      const rows = open !== "" && body.endsWith(open) ? body.slice(0, -open.length) : body;
      const { core, refs } = kind === "check" ? splitRefs(spec, body) : { core: rows, refs: [] };
      const scopes = scopesOfPredicate(spec, core);
      if (scopes === null) {
        fail({ ...base, check: CHECKS.P5, action: pol.cmd,
          evidence: `${pol.name}: ${body}`, message: "policy is not tenant-isolated or uses a predicate the spec does not declare" });
      } else if (pol.cmd === "SELECT") selectScopes.push(...scopes);
      const writes = pol.cmd === "INSERT" ? facts.insertCols : pol.cmd === "UPDATE" ? facts.updateCols : new Set<string>();
      for (const rel of spec.relations) {
        if (kind === "check" && writes.has(rel.field) && !refs.includes(rel)) {
          fail({ ...base, check: CHECKS.P10, action: pol.cmd, field: rel.field, evidence: `${pol.name}: ${body}`,
            message: `writes ${rel.field} without checking the ${rel.parent} row is visible in the same tenant` });
        }
      }
    }
    if (pol.using === undefined && pol.cmd !== "INSERT") fail({ ...base, check: CHECKS.P5, action: pol.cmd,
      evidence: pol.name, message: "policy without USING" });
  }
  for (const c of new Set([...facts.selectCols, ...facts.viewCols])) {
    const tag: Sensitivity = fieldOf(c)?.tag ?? "internal"; // the tenant column counts as internal
    for (const scope of selectScopes) {
      cells++;
      if (mayAccess(tp.tier, tag, scope)) continue;
      fail({ ...base, check: tag === "secret" ? CHECKS.P2 : CHECKS.P1, action: "select", field: c, sensitivity: tag, scope: scope.name,
        evidence: `emitted SQL: ${tp.role} can SELECT ${spec.table}.${c} (${facts.viewCols.has(c) ? `view ${viewName(spec, tp.tier.name)}` : "column grant"})`,
        message: why(tag, tp.tier, scope, false) });
    }
  }
  if ((facts.insertCols.size > 0 || facts.updateCols.size > 0 || facts.canDelete) && tp.tier.anonymous) {
    fail({ ...base, check: CHECKS.P8, action: "write",
      evidence: `emitted SQL grants ${tp.role} write privileges on ${spec.table}`, message: "anonymous role can write" });
  }
  for (const c of [...facts.insertCols, ...facts.updateCols]) {
    if (fieldOf(c)?.tag === "secret") {
      fail({ ...base, check: CHECKS.P2, action: "write", field: c, sensitivity: "secret",
        evidence: `emitted SQL: ${tp.role} can write ${c}`, message: "secret field is writable" });
    }
  }
  if (!sameSet(facts.selectCols, tp.read) || !sameSet(facts.viewCols, tp.read)) {
    fail({ ...base, check: CHECKS.P9, action: "select",
      evidence: `grant(${[...facts.selectCols].join(",")}) view(${[...facts.viewCols].join(",")}) plan(${tp.read.join(",")})`,
      message: "emitted read columns differ from the plan" });
  }
  const expected = expectedPolicies(spec, tp);
  const got = new Map(facts.policies.map((p) => [p.cmd, p] as const));
  for (const cmd of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
    const e = expected.get(cmd), g = got.get(cmd);
    const same = e === undefined ? g === undefined : g !== undefined && g.using === e.using && g.check === e.check;
    if (!same || facts.policies.filter((p) => p.cmd === cmd).length > 1) {
      fail({ ...base, check: CHECKS.P9, action: cmd, evidence: g === undefined ? "(none)" : `${g.name}: USING (${g.using ?? ""}) CHECK (${g.check ?? ""})`,
        message: `${cmd} policy differs from the plan` });
    }
  }
  return cells;
}

// ======================= artifact half: schema read-back =======================

const SCHEMA_FORBIDDEN = new RegExp(
  String.raw`\b(GRANT|REVOKE|ALTER\s+ROLE|CREATE\s+ROLE|POLICY|ROW\s+LEVEL|SECURITY\s+DEFINER|FUNCTION|TRIGGER|CREATE\s+RULE|BYPASSRLS|DISABLE)\b`, "i");

function checkSchema(gp: GraphPlan, schemaSql: string, fail: Fail): void {
  const lines = schemaSql.split("\n").map((l) => l.replace(/,$/, ""));
  const has = (l: string): boolean => lines.includes(l);
  for (const raw of schemaSql.split("\n")) {
    if (!raw.trim().startsWith("--") && SCHEMA_FORBIDDEN.test(raw)) {
      fail({ check: CHECKS.P5, entity: "*", tier: "*", action: "schema",
        evidence: raw.trim(), message: "schema.sql may only create tables and indexes (fail closed)" });
    }
  }
  for (const plan of gp.entities) {
    const spec = plan.spec;
    const base = { entity: spec.entity, tier: "*", action: "schema" };
    if (!has(`CREATE TABLE IF NOT EXISTS ${spec.table} (`)) fail({ ...base, check: CHECKS.P9, evidence: spec.table, message: "table missing from schema.sql" });
    if (!has(`  ${spec.tenant} uuid NOT NULL`)) fail({ ...base, check: CHECKS.P5, evidence: spec.table, message: "tenant column must be uuid NOT NULL" });
    if (spec.referenced && !has(tenantKeyDdl(spec))) {
      fail({ ...base, check: CHECKS.P10, evidence: tenantKeyDdl(spec).trim(), message: "referenced table lacks UNIQUE (tenant, key)" });
    }
    for (const rel of spec.relations) {
      if (!has(foreignKeyDdl(spec, rel))) {
        fail({ ...base, check: CHECKS.P10, field: rel.field,
          evidence: foreignKeyDdl(spec, rel).trim(), message: "relation is not a composite (tenant, key) FOREIGN KEY" });
      }
    }
    for (const f of spec.fields) {
      if (f.unique && !has(uniqueKeyDdl(spec, f))) {
        fail({ ...base, check: CHECKS.P9, field: f.name,
          evidence: uniqueKeyDdl(spec, f).trim(), message: `two rows of one tenant can hold the same ${f.name}` });
      }
      if (f.tag !== "minor_money") continue;
      if (!lines.some((l) => l.startsWith(`  ${f.name} bigint`) || l.startsWith(`  ${f.name} integer`))) {
        fail({ ...base, check: CHECKS.P7, field: f.name, sensitivity: f.tag,
          evidence: "schema.sql", message: `money column ${f.name} is not an integer type` });
      }
    }
  }
}

// ======================= artifact half: handler slice read-back =======================

interface SliceQuery { readonly text: string; readonly params: readonly string[] }
interface SliceTier {
  readonly anonymous: boolean;
  readonly read: readonly string[];
  readonly create: readonly string[];
  readonly update: readonly string[];
  readonly sql: { readonly [k: string]: SliceQuery | undefined };
}
interface SliceEntity {
  readonly path: string;
  readonly idempotency: boolean;
  readonly audit: boolean;
  readonly fields: readonly string[];
  readonly tiers: { readonly [t: string]: SliceTier | undefined };
}
interface SliceShape { readonly entities: { readonly [e: string]: SliceEntity | undefined }; readonly shared: { readonly [k: string]: SliceQuery | undefined } }

class SliceError extends Error {}
const strs = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || !v.every((x): x is string => typeof x === "string")) throw new SliceError(`${what} must be a string array`);
  return v;
};
const obj = (v: unknown, what: string): { readonly [k: string]: unknown } => {
  if (!isObject(v)) throw new SliceError(`${what} must be an object`);
  return v;
};
const queryOf = (v: unknown, what: string): SliceQuery => {
  const o = obj(v, what);
  if (typeof o["text"] !== "string") throw new SliceError(`${what}.text must be a string`);
  return { text: o["text"], params: strs(o["params"], `${what}.params`) };
};
const queries = (v: unknown, what: string): { [k: string]: SliceQuery } =>
  Object.fromEntries(Object.entries(obj(v, what)).map(([k, x]) => [k, queryOf(x, `${what}.${k}`)]));

/** Typed read of the slice JSON pulled out of a handler; throws SliceError on any shape drift. */
function readSlice(source: string): SliceShape {
  const root = obj(extractSlice(source), "slice");
  const entities: { [e: string]: SliceEntity } = {};
  for (const [name, raw] of Object.entries(obj(root["entities"], "entities"))) {
    const e = obj(raw, name);
    const tiers: { [t: string]: SliceTier } = {};
    for (const [t, rawT] of Object.entries(obj(e["tiers"], `${name}.tiers`))) {
      const x = obj(rawT, `${name}.${t}`);
      tiers[t] = {
        anonymous: x["anonymous"] === true, read: strs(x["read"], `${t}.read`), create: strs(x["create"], `${t}.create`),
        update: strs(x["update"], `${t}.update`), sql: queries(x["sql"], `${t}.sql`),
      };
    }
    entities[name] = {
      path: typeof e["path"] === "string" ? e["path"] : "", idempotency: e["idempotency"] === true, audit: e["audit"] === true,
      fields: Object.keys(obj(e["fields"], `${name}.fields`)), tiers,
    };
  }
  return { entities, shared: queries(root["shared"], "shared") };
}

const PARAM_OK = new RegExp([
  "^(claim:(tenant_id|subject_id|team_id|assigned_ids)|pk|cursor|limit|idem:(actor|key|hash|status|body)",
  "|audit:(request_id|tier|subject|entity|action|row_id|fields))$",
].join(""));

function checkQuery(spec: Spec | null, label: string, q: SliceQuery | undefined, fail: Fail, tier = "*"): void {
  if (q === undefined) return;
  const v = (message: string): void => fail({ check: CHECKS.P6, entity: spec?.entity ?? "*", tier, action: label, evidence: q.text, message });
  const stripped = q.text.replace(/'edg\.(tenant_id|subject_id|team_id|assigned_ids)'/g, "");
  if (/['"`;]|--|\/\*|\$\$|\$\{/.test(stripped)) v("query contains a literal, quote, comment or statement separator");
  const nums = [...stripped.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  const max = nums.length === 0 ? 0 : Math.max(...nums);
  if (max !== q.params.length) v(`query uses $1..$${max} but binds ${q.params.length} named params`);
  for (let i = 1; i <= max; i++) if (!nums.includes(i)) v(`placeholder $${i} is unused`);
  if (new Set(q.params).size !== q.params.length) v("duplicate param names");
  const fieldNames = new Set(spec?.fields.map((f) => f.name) ?? []);
  for (const p of q.params) {
    const ok = PARAM_OK.test(p) || (/^(value|set):[a-z_0-9]+$/.test(p) && fieldNames.has(p.slice(p.indexOf(":") + 1)));
    if (!ok) v(`unknown param name ${p}`);
  }
}

function checkSliceTier(spec: Spec, tp: TierPlan, t: SliceTier, fail: Fail): { cells: number; anyWrite: boolean } {
  const base = { entity: spec.entity, tier: tp.tier.name };
  const fieldOf = (n: string): FieldSpec | undefined => spec.fields.find((f) => f.name === n);
  let cells = 0, anyWrite = false;
  const scopes = tp.selectScopes.map((n) => spec.scopes.find((s) => s.name === n) ?? TENANT_WIDE);
  for (const c of t.read) {
    const f = fieldOf(c);
    if (f === undefined) { fail({ ...base, check: CHECKS.P9, action: "read", field: c,
      evidence: "handler slice", message: "handler projects an unknown column" }); continue; }
    for (const scope of scopes) {
      cells++;
      if (!mayAccess(tp.tier, f.tag, scope)) {
        fail({ ...base, check: f.tag === "secret" ? CHECKS.P2 : CHECKS.P1, action: "http-read", field: c, sensitivity: f.tag, scope: scope.name,
          evidence: `handler slice ${spec.entity}.tiers.${tp.tier.name}.read`, message: why(f.tag, tp.tier, scope, false) });
      }
    }
  }
  if (!sameSet(t.read, tp.read)) fail({ ...base, check: CHECKS.P9, action: "read",
    evidence: `slice(${t.read.join(",")}) plan(${tp.read.join(",")})`, message: "handler projection differs from the plan" });
  if (!sameSet(t.create, tp.grants.create?.fields ?? []) || !sameSet(t.update, tp.grants.update?.fields ?? [])) {
    fail({ ...base, check: CHECKS.P9, action: "write",
      evidence: `slice create(${t.create.join(",")}) update(${t.update.join(",")})`, message: "handler write fields differ from the plan" });
  }
  for (const a of ACTIONS) {
    const q = t.sql[a];
    const expected = tp.grants[a] !== undefined && (tp.read.length > 0 || (a !== "list" && a !== "get"));
    if ((q !== undefined) !== expected) fail({ ...base, check: CHECKS.P9, action: a,
      evidence: q?.text ?? "(none)", message: "handler route set differs from the plan" });
    checkQuery(spec, a, q, fail, tp.tier.name);
    if (q === undefined) continue;
    if (WRITE_ACTIONS.includes(a)) anyWrite = true;
    checkSliceQuery(spec, tp, t, a, q, fail);
  }
  checkQuery(spec, "setRole", t.sql["setRole"], fail, tp.tier.name);
  if (t.sql["setRole"]?.text !== `SET LOCAL ROLE ${tp.role}`) {
    fail({ ...base, check: CHECKS.P9, action: "*", evidence: t.sql["setRole"]?.text ?? "(none)", message: "tier does not switch to its own role" });
  }
  return { cells, anyWrite };
}

function checkSliceQuery(spec: Spec, tp: TierPlan, t: SliceTier, a: Action, q: SliceQuery, fail: Fail): void {
  const base = { entity: spec.entity, tier: tp.tier.name, action: a };
  if (a === "list" || a === "get") {
    const m = /^SELECT (.+?) FROM (\S+) /.exec(q.text);
    if (m === null || m[2] !== viewName(spec, tp.tier.name) || !sameSet(cols(m[1] ?? ""), tp.read)) {
      fail({ ...base, check: CHECKS.P9, evidence: q.text, message: "read query must select exactly the tier's columns from the tier's view" });
    }
  }
  if (a === "create" || a === "update") {
    const written = q.params.filter((p) => p.startsWith("value:")).map((p) => p.slice(6));
    if (!sameSet(written, a === "create" ? t.create : t.update)) {
      fail({ ...base, check: CHECKS.P9, evidence: q.text, message: "write query touches columns outside the tier's grant" });
    }
    for (const f of written) {
      if (spec.fields.find((x) => x.name === f)?.tag === "secret") {
        fail({ ...base, check: CHECKS.P2, field: f, sensitivity: "secret", evidence: q.text, message: "write query writes a secret field" });
      }
    }
  }
}

function checkHandler(gp: GraphPlan, source: string, fail: Fail): number {
  let slice: SliceShape;
  try { slice = readSlice(source); } catch (e) {
    fail({ check: CHECKS.P9, entity: "*", tier: "*", action: "*", evidence: String(e), message: "generated handler has no readable slice (fail closed)" });
    return 0;
  }
  let cells = 0, anyWrite = false, anyIdem = true, anyAudit = true;
  const declared = new Set(gp.entities.map((p) => p.spec.entity));
  for (const name of Object.keys(slice.entities)) {
    if (!declared.has(name)) fail({ check: CHECKS.P9, entity: name, tier: "*", action: "*",
      evidence: "slice", message: "handler serves an undeclared entity" });
  }
  for (const plan of gp.entities) {
    const spec = plan.spec;
    const e = slice.entities[spec.entity];
    if (e === undefined || e.path !== spec.path) {
      fail({ check: CHECKS.P9, entity: spec.entity, tier: "*", action: "*",
        evidence: "slice", message: "entity missing from handler or served on another path" });
      continue;
    }
    for (const f of e.fields) {
      if (spec.fields.find((x) => x.name === f)?.tag === "secret") {
        fail({ check: CHECKS.P2, entity: spec.entity, tier: "*", action: "*", field: f, sensitivity: "secret",
          evidence: "slice.fields", message: "secret field reaches the handler" });
      }
    }
    anyIdem &&= e.idempotency;
    anyAudit &&= e.audit;
    for (const tp of plan.tiers) {
      const t = e.tiers[tp.tier.name];
      if (t === undefined) { fail({ check: CHECKS.P9, entity: spec.entity, tier: tp.tier.name, action: "*",
        evidence: "slice", message: "tier missing from handler" }); continue; }
      const r = checkSliceTier(spec, tp, t, fail);
      cells += r.cells;
      anyWrite ||= r.anyWrite;
    }
  }
  for (const [k, q] of Object.entries(slice.shared)) checkQuery(null, `shared.${k}`, q, fail);
  if (anyWrite) {
    const guardIdem = source.includes("// EDG-GUARD:idempotency") && source.includes('throw new HttpError(428, "idempotency_key_required"');
    if (!anyIdem || !guardIdem) {
      fail({ check: CHECKS.P3, entity: "*", tier: "*", action: "write",
        evidence: `slice.idempotency=${anyIdem} guard=${guardIdem}`, message: "handler can write without an Idempotency-Key" });
    }
    const guardAudit = source.includes("// EDG-GUARD:audit") && source.includes("run(sql, shared.audit,");
    if (!anyAudit || !guardAudit) {
      fail({ check: CHECKS.P4, entity: "*", tier: "*", action: "write",
        evidence: `slice.audit=${anyAudit} guard=${guardAudit}`, message: "handler can write without an audit row" });
    }
  }
  return cells;
}

/** Read the emitted artifacts back and check them against the lattice and the plan. */
export function proveArtifacts(gp: GraphPlan, art: Artifacts): Proof {
  const { fail, violations } = collector();
  const parsed = parsePolicySql(gp, art.policySql, fail);
  let cells = 0;
  for (const tp of gp.entities[0]?.tiers ?? []) {
    if (!parsed.createdPrincipals.has(tp.role)) fail({ check: CHECKS.P9, entity: "*", tier: tp.tier.name, action: "*",
      evidence: tp.role, message: "tier role is never created" });
  }
  for (const plan of gp.entities) {
    const spec = plan.spec;
    if (!parsed.rlsEnabled.has(spec.table) || !parsed.rlsForced.has(spec.table)) {
      fail({ check: CHECKS.P5, entity: spec.entity, tier: "*", action: "*",
        evidence: spec.table, message: "row-level security must be ENABLED and FORCED on the table" });
    }
    for (const tp of plan.tiers) {
      const facts = parsed.facts.get(`${tp.role}|${spec.table}`) ?? emptyFacts();
      cells += checkRoleFacts(spec, tp, facts, fail);
    }
  }
  checkSchema(gp, art.schemaSql, fail);
  cells += checkHandler(gp, art.handlerSource, fail);
  return { ok: violations.length === 0, spec: gp.graph.name, cells: { plan: 0, artifact: cells }, checks: Object.values(CHECKS), violations };
}

/** Both halves: the plan lattice, then the artifact read-back. */
export function prove(gp: GraphPlan, art: Artifacts): Proof {
  const s = proveStatic(gp);
  const a = proveArtifacts(gp, art);
  const violations = [...s.violations, ...a.violations];
  return { ok: violations.length === 0, spec: gp.graph.name, cells: { plan: s.cells.plan, artifact: a.cells.artifact }, checks: s.checks, violations };
}

export function formatCounterexample(c: Counterexample): string {
  const fieldPart = c.field === undefined ? null : `${c.field}${c.sensitivity === undefined ? "" : `(${c.sensitivity})`}`;
  const cell = [c.entity, c.tier, c.action, fieldPart, c.scope === undefined ? null : `@${c.scope}`].filter((x) => x !== null).join(" x ");
  return `${c.check}\n    cell:     ${cell}\n    why:      ${c.message}\n    evidence: ${c.evidence}`;
}
