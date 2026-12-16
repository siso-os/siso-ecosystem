#!/usr/bin/env node
// EDG Intent Report: deterministic plain-English rendering of a graph + its proof, for a founder who never reads code.
//   intent-report <graph.edg.json> [--before OLD.edg.json] [--static] [--hide P3,P4] [--trust P5=PROVEN] [--json]
// Sections: 1 who can see what (P1 lattice) | 2 what touches money (P7/P3/P4) | 3 what changed (--before) | 4 law & trust table.
// Soundness (the /statechart rules applied to business laws): a view can never hide a failing or unproven law or finding,
// and can never change a trust class or paint an unproven law green. Statuses come only from the proof, never from a view.
// Exit 0 = every law PROVEN; 1 = an EDG finding (a failing or unproven law); 2 = invalid input or a soundness violation.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseSpecText } from "./compiler.ts";
import { emitSql } from "./emit-sql.ts";
import { emitHttp } from "./emit-http.ts";
import { CHECKS, prove, proveStatic } from "./prover.ts";
import type { Counterexample, Proof } from "./prover.ts";
import { buildPlan, WRITE_ACTIONS } from "./spec.ts";
import type { Action, Graph, Plan, Sensitivity, Spec, TierPlan } from "./spec.ts";

export const LAW_IDS = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9", "P10"] as const satisfies readonly (keyof typeof CHECKS)[];
export type LawId = (typeof LAW_IDS)[number];
export const TRUST_CLASSES = ["FAILED", "ASSUMED", "CHECKED", "PROVEN"] as const;
/** PROVEN: closed over every cell in scope. CHECKED: only part of the law ran. ASSUMED: not checked. FAILED: a counterexample exists. */
export type TrustClass = (typeof TRUST_CLASSES)[number];
export type Color = "green" | "amber" | "red";

const RANK: Readonly<Record<TrustClass, number>> = { FAILED: 0, ASSUMED: 1, CHECKED: 2, PROVEN: 3 };
const COLOR: Readonly<Record<TrustClass, Color>> = { FAILED: "red", ASSUMED: "amber", CHECKED: "amber", PROVEN: "green" };

/** One plain sentence per law: what the founder can rely on when it is PROVEN. */
export const LAW_TEXT: Readonly<Record<LawId, string>> = {
  P1: "Each tier sees only the pii, internal and money fields its rules and scopes allow",
  P2: "Secret fields can never be read or written through generated code",
  P3: "Every write requires an Idempotency-Key, so a retry can never charge or change twice",
  P4: "Every write appends an audit row",
  P5: "Every row is fenced to its own tenant by forced row-level security",
  P6: "All SQL is constant text with numbered parameters, so input can never become code",
  P7: "Money is stored as whole minor units, never as a float",
  P8: "Anonymous visitors can never write",
  P9: "The generated database grants, views and handler match the plan exactly",
  P10: "Links between records stay inside one tenant, and the writer can see the linked record",
};

/** Laws the plan lattice decides on its own; the rest need the artifact read-back (P9/P10 partly, P5/P6 wholly). */
const PLAN_CLOSED: ReadonlySet<LawId> = new Set(["P1", "P2", "P3", "P4", "P7", "P8"]);
const PLAN_PARTIAL: ReadonlySet<LawId> = new Set(["P9", "P10"]);
const SECRET_CLAUSE = "secret fields are unreachable across all tiers";

export class SoundnessError extends Error {
  readonly code = "EDG_INTENT_UNSOUND";
  constructor(message: string) { super(message); this.name = "SoundnessError"; }
}
export class IntentInputError extends Error {
  readonly code = "EDG_INTENT_INPUT";
  constructor(message: string) { super(message); this.name = "IntentInputError"; }
}

export interface LawRow {
  readonly id: LawId; readonly check: string; readonly law: string; readonly trust: TrustClass; readonly color: Color;
  readonly basis: string; readonly findings: readonly string[]; readonly shown: boolean;
}
export interface IntentReport {
  readonly spec: string; readonly ok: boolean; readonly exitCode: 0 | 1; readonly headline: string;
  readonly access: readonly string[]; readonly money: readonly string[]; readonly changes: readonly string[] | null;
  readonly laws: readonly LawRow[]; readonly text: string;
}
export interface IntentOptions {
  /** The graph before the change: renders Section 3 (computed lattice diff). */
  readonly before?: Graph;
  /** A view may collapse PROVEN laws only. Hiding a failing or unproven law throws SoundnessError. */
  readonly hide?: readonly string[];
  /** A view may restate a trust class only as the proof derives it. Any change throws SoundnessError. */
  readonly trust?: { readonly [law: string]: string };
}

// ======================= laws: derived from the proof only =======================

const ID_OF: ReadonlyMap<string, LawId> = new Map(LAW_IDS.map((id) => [CHECKS[id], id] as const));
const isLawId = (s: string): s is LawId => (LAW_IDS as readonly string[]).includes(s);
const isTrust = (s: string): s is TrustClass => (TRUST_CLASSES as readonly string[]).includes(s);

export function formatFinding(c: Counterexample): string {
  const parts = [c.entity, c.tier, c.action];
  if (c.field !== undefined) parts.push(c.sensitivity === undefined ? c.field : `${c.field} (${c.sensitivity})`);
  if (c.scope !== undefined) parts.push(`scope ${c.scope}`);
  return `${parts.join(" / ")}: ${c.message} [evidence: ${c.evidence}]`;
}

function lawOf(c: Counterexample): LawId {
  const id = ID_OF.get(c.check);
  if (id === undefined) throw new SoundnessError(`proof finding names unknown check ${JSON.stringify(c.check)}; it cannot be mapped to a law and would be hidden`);
  return id;
}

/** The law table exactly as the proof determines it. Views and renderers may never deviate from this. */
export function deriveLaws(proof: Proof): readonly LawRow[] {
  if (proof.ok !== (proof.violations.length === 0)) {
    throw new SoundnessError(`proof.ok=${String(proof.ok)} disagrees with its ${proof.violations.length} finding(s)`);
  }
  const findings = new Map<LawId, string[]>(LAW_IDS.map((id) => [id, []]));
  for (const v of proof.violations) findings.get(lawOf(v))?.push(formatFinding(v));
  const planRan = proof.cells.plan > 0, artifactRan = proof.cells.artifact > 0;
  return LAW_IDS.map((id): LawRow => {
    const f = findings.get(id) ?? [];
    let trust: TrustClass, basis: string;
    if (f.length > 0) { trust = "FAILED"; basis = `${f.length} finding(s)`; }
    else if (planRan && artifactRan) { trust = "PROVEN"; basis = `closed over ${proof.cells.plan} plan + ${proof.cells.artifact} artifact cells`; }
    else if (planRan && PLAN_CLOSED.has(id)) { trust = "PROVEN"; basis = `closed over ${proof.cells.plan} plan cells`; }
    else if (planRan && PLAN_PARTIAL.has(id)) { trust = "CHECKED"; basis = `plan half only, ${proof.cells.plan} cells; artifact read-back not run`; }
    else { trust = "ASSUMED"; basis = planRan ? "not checked: artifact read-back not run" : "not checked: no proof cells ran"; }
    return { id, check: CHECKS[id], law: LAW_TEXT[id], trust, color: COLOR[trust], basis, findings: f, shown: true };
  });
}

const exitOf = (laws: readonly LawRow[]): 0 | 1 => (laws.every((l) => l.trust === "PROVEN") ? 0 : 1);

function headlineOf(spec: string, laws: readonly LawRow[]): string {
  const open = laws.filter((l) => l.trust !== "PROVEN");
  if (open.length === 0) return `EDG INTENT REPORT ${spec}: ALL ${laws.length} LAWS PROVEN (exit 0)`;
  return `EDG INTENT REPORT ${spec}: ${open.length} OF ${laws.length} LAWS NOT PROVEN (exit 1): ${open.map((l) => `${l.id} ${l.trust}`).join(", ")}`;
}

const rowLine = (l: LawRow): string => `${l.trust.padEnd(8)} ${l.id.padEnd(4)} ${l.law} (${l.basis})`;
const findingLine = (f: string): string => `${" ".repeat(14)}- ${f}`;
const lawBlock = (l: LawRow): string => [rowLine(l), ...l.findings.map(findingLine)].join("\n");
const collapsedLine = (ids: readonly string[]): string => `(${ids.length} PROVEN law(s) collapsed by this view: ${ids.join(", ")})`;
const ROW_RE = /^(PROVEN|CHECKED|ASSUMED|FAILED) +(P\d{1,2}) /;
const TAG_RE = /\[(P\d{1,2}) (PROVEN|CHECKED|ASSUMED|FAILED)\b/g;

// ======================= Section 1: who can see what =======================

const READ_ACTIONS: readonly Action[] = ["list", "get"];
const TAG_ORDER: readonly Sensitivity[] = ["pii", "minor_money", "internal", "public", "secret"];

function rowsPhrase(spec: Spec, scopeNames: readonly string[]): string {
  const phrases = scopeNames.map((n) => {
    const s = spec.scopes.find((x) => x.name === n);
    if (s === undefined || s.column === undefined) return "all in their tenant";
    if (s.op === "flag") return `where ${s.column} is ${String(s.flag)}`;
    if (s.op === "in") return `where ${s.column} is one of their assigned ids`;
    if (s.subject) return `only their own, where ${s.column} = their subject id`;
    return `where ${s.column} = their ${s.claim ?? "claim"}`;
  });
  if (phrases.includes("all in their tenant")) return "all in their tenant";
  return [...new Set(phrases)].join(" or ");
}

function readScopes(tp: TierPlan): readonly string[] {
  const s = new Set<string>();
  for (const a of READ_ACTIONS) for (const n of tp.grants[a]?.scopes ?? []) s.add(n);
  return [...s];
}

function readFlag(violations: readonly Counterexample[], entity: string, tier: string, field: string): LawId | null {
  for (const v of violations) {
    const id = ID_OF.get(v.check);
    if ((id === "P1" || id === "P2") && v.entity === entity && v.tier === tier && v.field === field
      && !(WRITE_ACTIONS as readonly string[]).includes(v.action) && v.action !== "write") return id;
  }
  return null;
}

function accessLines(graph: Graph, plans: readonly Plan[], laws: ReadonlyMap<LawId, LawRow>, violations: readonly Counterexample[]): string[] {
  const p2Proven = laws.get("P2")?.trust === "PROVEN";
  const out: string[] = [];
  for (const plan of plans) {
    const spec = plan.spec;
    const secrets = spec.fields.filter((f) => f.tag === "secret");
    const secretClause = p2Proven && secrets.length > 0 && plan.tiers.every((tp) => secrets.every((f) => !tp.read.includes(f.name)));
    for (const tp of plan.tiers) {
      const tier = tp.tier.name;
      const clauses: string[] = [];
      if (tp.read.length === 0) clauses.push(`${tier} cannot view any ${spec.entity} field`);
      else {
        const seen = tp.read.map((n) => {
          const f = spec.fields.find((x) => x.name === n);
          const bad = readFlag(violations, spec.entity, tier, n);
          return bad === null ? `${spec.entity}.${n}` : `${spec.entity}.${n} (${f?.tag ?? "unknown"}, VIOLATES ${bad})`;
        });
        clauses.push(`${tier} can view ${seen.join(", ")} (rows: ${rowsPhrase(spec, readScopes(tp))})`);
        const hidden = spec.fields.filter((f) => !tp.read.includes(f.name) && !(secretClause && f.tag === "secret"));
        const groups = TAG_ORDER.map((tag) => hidden.filter((f) => f.tag === tag))
          .filter((g) => g.length > 0)
          .map((g) => `${g.map((f) => `${spec.entity}.${f.name}`).join(", ")} (${g[0]?.tag ?? ""})`);
        if (groups.length > 0) clauses.push(`cannot view ${groups.join(", ")}`);
      }
      if (secretClause) clauses.push(SECRET_CLAUSE);
      out.push(clauses.join("; "));
    }
  }
  if (graph.entities.length === 0) out.push("no entities are declared");
  return out;
}

// ======================= Section 2: what touches money =======================

function cellFails(violations: readonly Counterexample[], law: LawId, entity: string, tier: string, action: string): boolean {
  return violations.some((v) => ID_OF.get(v.check) === law && (v.entity === entity || v.entity === "*")
    && (v.tier === tier || v.tier === "*") && (v.action === action || v.action === "*" || v.action === "write"));
}

function moneyLines(plans: readonly Plan[], laws: ReadonlyMap<LawId, LawRow>, violations: readonly Counterexample[]): string[] {
  const tag = (id: LawId): string => `[${id} ${laws.get(id)?.trust ?? "ASSUMED"}]`;
  const fields: string[] = [], commands: string[] = [];
  for (const plan of plans) {
    const spec = plan.spec;
    const floatMoney = new Set(violations.filter((v) => ID_OF.get(v.check) === "P7" && v.entity === spec.entity).map((v) => v.field ?? ""));
    for (const f of spec.fields) {
      if (f.tag !== "minor_money" && !floatMoney.has(f.name)) continue;
      const readers = plan.tiers.filter((tp) => tp.read.includes(f.name)).map((tp) => tp.tier.name);
      const writers = plan.tiers.map((tp) => {
        const acts = (["create", "update"] as const).filter((a) => tp.grants[a]?.fields.includes(f.name) === true);
        return acts.length === 0 ? null : `${tp.tier.name} (${acts.join(", ")})`;
      }).filter((x) => x !== null);
      const kind = floatMoney.has(f.name) ? `${f.type}, but money must be whole minor units` : `${f.type} minor units`;
      fields.push(`${spec.entity}.${f.name}: ${kind} ${tag("P7")}; readable by ${readers.length === 0 ? "no tier" : readers.join(", ")}; `
        + `written by ${writers.length === 0 ? "no tier" : writers.join(", ")}`);
    }
    const moneyNames = spec.fields.filter((f) => f.tag === "minor_money" || floatMoney.has(f.name)).map((f) => f.name);
    for (const tp of plan.tiers) {
      for (const action of WRITE_ACTIONS) {
        const g = tp.grants[action];
        if (g === undefined) continue;
        const touched = action === "delete" ? moneyNames : moneyNames.filter((n) => g.fields.includes(n));
        const what = action === "delete" ? `${tp.tier.name} delete ${spec.entity}` : `${tp.tier.name} ${action} ${spec.entity} (${g.fields.join(", ")})`;
        const money = touched.length === 0 ? "" : `, touches money (${touched.join(", ")})`;
        const idem = cellFails(violations, "P3", spec.entity, tp.tier.name, action) ? "Idempotency-Key NOT required" : "Idempotency-Key required";
        const audit = cellFails(violations, "P4", spec.entity, tp.tier.name, action) ? "NOT audited" : "audit row appended";
        commands.push(`${what}${money}: ${idem} ${tag("P3")}; ${audit} ${tag("P4")}`);
      }
    }
  }
  return [
    "Money fields:", ...(fields.length === 0 ? ["- none declared"] : fields.map((l) => `- ${l}`)),
    "Write commands:", ...(commands.length === 0 ? ["- no tier can write"] : commands.map((l) => `- ${l}`)),
  ];
}

// ======================= Section 3: what changed (computed, never summarized) =======================

interface Facts {
  readonly tiers: ReadonlySet<string>; readonly entities: ReadonlySet<string>;
  readonly reads: ReadonlySet<string>; readonly writes: ReadonlySet<string>; readonly money: ReadonlySet<string>;
  readonly tags: ReadonlyMap<string, Sensitivity>; readonly rows: ReadonlyMap<string, string>;
  readonly idempotency: boolean; readonly audit: boolean;
}

function latticeFacts(graph: Graph): Facts {
  const gp = buildPlan(graph);
  const reads = new Set<string>(), writes = new Set<string>(), money = new Set<string>();
  const tags = new Map<string, Sensitivity>(), rows = new Map<string, string>();
  for (const plan of gp.entities) {
    const e = plan.spec.entity;
    for (const f of plan.spec.fields) {
      tags.set(`${e}.${f.name}`, f.tag);
      if (f.tag === "minor_money") money.add(`${e}.${f.name}`);
    }
    for (const tp of plan.tiers) {
      const t = tp.tier.name;
      for (const f of tp.read) reads.add(`${t} can view ${e}.${f}`);
      if (tp.read.length > 0) rows.set(`${t} on ${e}`, rowsPhrase(plan.spec, readScopes(tp)));
      for (const a of ["create", "update"] as const) for (const f of tp.grants[a]?.fields ?? []) writes.add(`${t} can ${a} ${e}.${f}`);
      if (tp.grants.delete !== undefined) writes.add(`${t} can delete ${e}`);
    }
  }
  const first = gp.entities[0]?.spec;
  return {
    tiers: new Set(graph.tiers.map((t) => t.name)), entities: new Set(graph.entities.map((s) => s.entity)),
    reads, writes, money, tags, rows, idempotency: first?.idempotency ?? true, audit: first?.audit ?? true,
  };
}

const sorted = (xs: Iterable<string>): string[] => [...xs].toSorted();
const minus = (a: ReadonlySet<string>, b: ReadonlySet<string>): string[] => sorted([...a].filter((x) => !b.has(x)));

/** Lattice diff of two graphs as deterministic plain-English lines. Empty when nothing a founder cares about changed. */
export function diffIntentReports(beforeGraph: Graph, afterGraph: Graph): readonly string[] {
  const b = latticeFacts(beforeGraph), a = latticeFacts(afterGraph);
  const out: string[] = [];
  for (const t of minus(a.tiers, b.tiers)) out.push(`NEW TIER: ${t}`);
  for (const t of minus(b.tiers, a.tiers)) out.push(`REMOVED TIER: ${t}`);
  for (const e of minus(a.entities, b.entities)) out.push(`NEW ENTITY: ${e}`);
  for (const e of minus(b.entities, a.entities)) out.push(`REMOVED ENTITY: ${e}`);
  for (const r of minus(a.reads, b.reads)) out.push(`ADDED READ: ${r}`);
  for (const r of minus(b.reads, a.reads)) out.push(`REMOVED READ: ${r}`);
  for (const k of sorted(a.rows.keys())) {
    const before = b.rows.get(k), after = a.rows.get(k);
    if (before !== undefined && after !== undefined && before !== after) out.push(`CHANGED ROWS: ${k}: ${before} -> ${after}`);
  }
  for (const w of minus(a.writes, b.writes)) out.push(`ADDED WRITE: ${w}`);
  for (const w of minus(b.writes, a.writes)) out.push(`REMOVED WRITE: ${w}`);
  for (const m of minus(a.money, b.money)) out.push(`NEW MONEY FIELD: ${m}`);
  for (const m of minus(b.money, a.money)) out.push(`REMOVED MONEY FIELD: ${m}`);
  for (const k of sorted(a.tags.keys())) {
    const before = b.tags.get(k), after = a.tags.get(k);
    if (before !== undefined && after !== undefined && before !== after) out.push(`RETAGGED: ${k} from ${before} to ${after}`);
  }
  if (b.idempotency && !a.idempotency) out.push("DROPPED GUARD: writes no longer require an Idempotency-Key");
  if (!b.idempotency && a.idempotency) out.push("ADDED GUARD: every write now requires an Idempotency-Key");
  if (b.audit && !a.audit) out.push("DROPPED GUARD: writes are no longer audited");
  if (!b.audit && a.audit) out.push("ADDED GUARD: every write is now audited");
  return out;
}

// ======================= render + soundness =======================

function applyView(derived: readonly LawRow[], opts: IntentOptions): LawRow[] {
  const hide = new Set<string>();
  for (const id of opts.hide ?? []) {
    if (!isLawId(id)) throw new IntentInputError(`--hide names unknown law ${JSON.stringify(id)} (use ${LAW_IDS.join(", ")})`);
    hide.add(id);
  }
  const overrides = Object.entries(opts.trust ?? {});
  for (const [id, cls] of overrides) {
    if (!isLawId(id)) throw new IntentInputError(`--trust names unknown law ${JSON.stringify(id)}`);
    if (!isTrust(cls)) throw new IntentInputError(`--trust ${id}=${cls}: trust class must be one of ${TRUST_CLASSES.join(", ")}`);
  }
  return derived.map((row): LawRow => {
    const want = (opts.trust ?? {})[row.id];
    if (want !== undefined && want !== row.trust) {
      const verb = isTrust(want) && RANK[want] > RANK[row.trust] ? "upgrade" : "change";
      throw new SoundnessError(`view tries to ${verb} ${row.id} from ${row.trust} to ${want}; trust classes come only from the proof`);
    }
    if (hide.has(row.id) && row.trust !== "PROVEN") {
      throw new SoundnessError(`view tries to hide ${row.id} (${row.trust}); a view can never hide a failing or unproven law`);
    }
    return hide.has(row.id) ? { ...row, shown: false } : row;
  });
}

/** Render the report. Throws SoundnessError if the view (opts.hide / opts.trust) would hide or upgrade a law. */
export function renderIntentReport(graph: Graph, proof: Proof, opts: IntentOptions = {}): IntentReport {
  if (proof.spec !== graph.name) throw new IntentInputError(`proof is for ${JSON.stringify(proof.spec)}, graph is ${JSON.stringify(graph.name)}`);
  const derived = deriveLaws(proof);
  const laws = applyView(derived, opts);
  const byId = new Map(laws.map((l) => [l.id, l] as const));
  const plans = buildPlan(graph).entities;
  const access = accessLines(graph, plans, byId, proof.violations);
  const money = moneyLines(plans, byId, proof.violations);
  const changes = opts.before === undefined ? null : diffIntentReports(opts.before, graph);
  const exitCode = exitOf(derived);
  const headline = headlineOf(graph.name, derived);
  const hidden = laws.filter((l) => !l.shown).map((l) => l.id);
  const lines = [
    headline, "",
    "1. WHO CAN SEE WHAT", ...access.map((l) => `- ${l}`), "",
    "2. WHAT TOUCHES MONEY", ...money, "",
    ...(changes === null ? [] : [
      "3. WHAT CHANGED", ...(changes.length === 0 ? ["- no change to who can see, write or touch money"] : changes.map((l) => `- ${l}`)), "",
    ]),
    `${changes === null ? 3 : 4}. LAW & TRUST TABLE (PROVEN = closed over every cell; CHECKED = partly run; ASSUMED = not checked; FAILED = counterexample)`,
    `${"TRUST".padEnd(8)} ${"LAW".padEnd(4)} WHAT IT GUARANTEES`,
    ...laws.filter((l) => l.shown).map(lawBlock),
    ...(hidden.length === 0 ? [] : [collapsedLine(hidden)]),
  ];
  const report: IntentReport = { spec: graph.name, ok: proof.ok, exitCode, headline, access, money, changes, laws, text: `${lines.join("\n")}\n` };
  assertIntentReportSound(report, proof);
  return report;
}

/**
 * The /statechart soundness rules, checked against the proof: every law present once, every finding shown,
 * no trust class changed, no colour repainted, no failing/unproven law hidden, and the text agrees with all of it.
 */
export function assertIntentReportSound(report: IntentReport, proof: Proof): void {
  const derived = deriveLaws(proof);
  if (report.spec !== proof.spec) throw new SoundnessError(`report is for ${report.spec} but the proof is for ${proof.spec}`);
  const ids = report.laws.map((l) => l.id);
  for (const id of LAW_IDS) {
    const n = ids.filter((x) => x === id).length;
    if (n === 0) throw new SoundnessError(`report hides law ${id} entirely (${LAW_TEXT[id]})`);
    if (n > 1) throw new SoundnessError(`report lists law ${id} ${n} times`);
  }
  if (ids.length !== LAW_IDS.length) throw new SoundnessError(`report invents laws: ${ids.filter((x) => !isLawId(x)).join(", ")}`);
  for (const want of derived) {
    const got = report.laws.find((l) => l.id === want.id);
    if (got === undefined) throw new SoundnessError(`report hides law ${want.id}`);
    if (got.trust !== want.trust) {
      const verb = isTrust(got.trust) && RANK[got.trust] > RANK[want.trust] ? "upgrades" : "changes";
      throw new SoundnessError(`report ${verb} ${want.id} from ${want.trust} to ${String(got.trust)}; trust classes come only from the proof`);
    }
    if (got.color !== want.color) throw new SoundnessError(`report repaints ${want.id} ${got.color}; ${want.trust} is ${want.color}`);
    if (!got.shown && want.trust !== "PROVEN") throw new SoundnessError(`report hides ${want.id} (${want.trust}); only PROVEN laws may be collapsed`);
    const missing = want.findings.filter((f) => !got.findings.includes(f));
    if (missing.length > 0) throw new SoundnessError(`report hides ${missing.length} failing node(s) of ${want.id}: ${missing[0] ?? ""}`);
    if (got.findings.length !== want.findings.length) throw new SoundnessError(`report invents findings for ${want.id}`);
    if (got.check !== want.check || got.law !== want.law || got.basis !== want.basis) throw new SoundnessError(`report rewrites the statement of ${want.id}`);
  }
  const exitCode = exitOf(derived);
  if (report.ok !== proof.ok) throw new SoundnessError(`report.ok=${String(report.ok)} but proof.ok=${String(proof.ok)}`);
  if (report.exitCode !== exitCode) throw new SoundnessError(`report exits ${report.exitCode} but the proof demands ${exitCode}`);
  const headline = headlineOf(proof.spec, derived);
  if (report.headline !== headline) throw new SoundnessError(`report headline ${JSON.stringify(report.headline)} disagrees with the proof`);
  // The text must say exactly what the structured report says.
  const lines = report.text.split("\n");
  if (lines[0] !== headline) throw new SoundnessError("report text opens with a headline the proof does not support");
  const rowsSeen = new Map<string, number>();
  for (const line of lines) {
    const m = ROW_RE.exec(line);
    if (m === null) continue;
    const id = m[2] ?? "";
    rowsSeen.set(id, (rowsSeen.get(id) ?? 0) + 1);
    const want = derived.find((l) => l.id === id);
    if (want === undefined) throw new SoundnessError(`report text shows an unknown law row ${id}`);
    if (line !== rowLine(want)) throw new SoundnessError(`report text rewrites the ${id} row as ${JSON.stringify(line)}`);
  }
  for (const want of derived) {
    const shown = report.laws.find((l) => l.id === want.id)?.shown === true;
    const n = rowsSeen.get(want.id) ?? 0;
    if (shown && n !== 1) throw new SoundnessError(`report text shows the ${want.id} row ${n} times`);
    if (!shown && n !== 0) throw new SoundnessError(`report text shows collapsed law ${want.id}`);
    if (shown && !report.text.includes(`${lawBlock(want)}\n`)) throw new SoundnessError(`report text hides findings under ${want.id}`);
  }
  const hidden = report.laws.filter((l) => !l.shown).map((l) => l.id);
  if (hidden.length > 0 && !lines.includes(collapsedLine(hidden))) throw new SoundnessError("report collapses laws without saying so");
  for (const m of report.text.matchAll(TAG_RE)) {
    const want = derived.find((l) => l.id === m[1]);
    if (want === undefined || want.trust !== m[2]) {
      throw new SoundnessError(`report text tags ${m[1] ?? "?"} as ${m[2] ?? "?"}, but the proof says ${want?.trust ?? "no such law"}`);
    }
  }
  if (report.text.includes(SECRET_CLAUSE) && derived.find((l) => l.id === "P2")?.trust !== "PROVEN") {
    throw new SoundnessError(`report claims "${SECRET_CLAUSE}" while P2 is not PROVEN`);
  }
}

// ======================= proving + CLI =======================

/** Prove a graph: the plan lattice, then (when it holds and staticOnly is false) the in-memory artifact read-back. */
export function proveGraph(graph: Graph, opts: { readonly staticOnly?: boolean; readonly specSha256?: string } = {}): Proof {
  const plan = buildPlan(graph);
  const s = proveStatic(plan);
  if (!s.ok || opts.staticOnly === true) return s;
  const sql = emitSql(plan);
  const hash = opts.specSha256 ?? createHash("sha256").update(JSON.stringify(graph)).digest("hex");
  const http = emitHttp(plan, sql, hash);
  return prove(plan, { schemaSql: sql.schemaSql, policySql: sql.policySql, handlerSource: http.source });
}

const USAGE = "usage: intent-report <graph.edg.json> [--before OLD.edg.json] [--static] [--hide P3,P4] [--trust P5=PROVEN] [--json]";

function loadGraph(path: string): { graph: Graph; sha: string } {
  let text: string;
  try { text = readFileSync(resolve(path), "utf8"); } catch (e) { throw new IntentInputError(`cannot read ${path}: ${String(e)}`); }
  return { graph: parseSpecText(text), sha: createHash("sha256").update(text).digest("hex") };
}

export function runCli(argv: readonly string[], out: (s: string) => void, err: (s: string) => void): 0 | 1 | 2 {
  try {
    const { positionals, values } = parseArgs({
      args: [...argv], allowPositionals: true, strict: true,
      options: {
        before: { type: "string" }, static: { type: "boolean", default: false },
        hide: { type: "string" }, trust: { type: "string" }, json: { type: "boolean", default: false },
      },
    });
    const input = positionals[0];
    if (input === undefined || positionals.length > 1) throw new IntentInputError(USAGE);
    const { graph, sha } = loadGraph(input);
    const before = values.before === undefined ? undefined : loadGraph(values.before).graph;
    const hide = values.hide === undefined ? [] : values.hide.split(",").map((s) => s.trim()).filter((s) => s !== "");
    const trust: { [law: string]: string } = {};
    for (const pair of values.trust === undefined ? [] : values.trust.split(",").map((s) => s.trim()).filter((s) => s !== "")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new IntentInputError(`--trust expects LAW=CLASS pairs, got ${JSON.stringify(pair)}`);
      trust[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const proof = proveGraph(graph, { staticOnly: values.static, specSha256: sha });
    const report = renderIntentReport(graph, proof, { ...(before === undefined ? {} : { before }), hide, trust });
    out(values.json ? `${JSON.stringify(report, null, 2)}\n` : report.text);
    return report.exitCode;
  } catch (e) {
    if (e instanceof SoundnessError) { err(`intent-report SOUNDNESS VIOLATION: ${e.message}\n`); return 2; }
    err(`intent-report INVALID INPUT: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMain()) {
  process.exitCode = runCli(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
