// Multiplier #3: Executable Industry Digital Twin Pre-DB Invariant & Vaccine Simulator (siso.edg.twin-report/1).
import { buildPlan } from "./spec.ts";
import type { Action, FieldSpec, Graph, Scalar, ScopeSpec, Spec, TierPlan } from "./spec.ts";
import { mayAccess, proveStatic } from "./prover.ts";

export const TWIN_REPORT_SCHEMA = "siso.edg.twin-report/1" as const;
export const VACCINE_FIXTURE_SCHEMA = "siso.edg.vaccine-fixture/1" as const;

export interface SeedEntityRecord {
  entity: string;
  id: string;
  tenantId: string;
  values: Readonly<Record<string, Scalar>>;
}
export interface TwinTransition {
  id: string;
  entity: string;
  recordId: string;
  tenantId: string;
  tier: string;
  action: Action;
  field?: string;
  fromState?: string;
  toState?: string;
  values?: Readonly<Record<string, Scalar>>;
  subjectId?: string;
  teamId?: string;
  assignedIds?: readonly string[];
}
export interface UniqueConstraintSpec {
  name: string;
  entity: string;
  fields: readonly string[];
  caseInsensitive?: boolean;
  scopeByTenant?: boolean;
}
export interface StateMachineSpec {
  entity: string;
  field: string;
  initialStates: readonly string[];
  transitions: readonly { from: string; to: string; allowedTiers?: readonly string[] }[];
}
export interface TwinSimOptions {
  nowIso?: string;
  uniqueConstraints?: readonly UniqueConstraintSpec[];
  stateMachines?: readonly StateMachineSpec[];
  minTransitionCoveragePct?: number;
  invariants?: readonly {
    id: string;
    entity: string;
    description: string;
    check: (r: SeedEntityRecord, store: ReadonlyMap<string, readonly SeedEntityRecord[]>) => string | null;
  }[];
}
export type TwinViolationKind =
  | "DUPLICATE_UNIQUE_KEY"
  | "FOREIGN_KEY_VIOLATION"
  | "CROSS_TENANT_REF"
  | "UNREACHABLE_STATE"
  | "UNREACHABLE_TRANSITION"
  | "UNTESTED_TRANSITION"
  | "INVALID_TRANSITION"
  | "FORBIDDEN_TRANSITION"
  | "POLICY_VIOLATION"
  | "INVARIANT_VIOLATION";
export interface TwinViolation {
  id: string;
  kind: TwinViolationKind;
  severity: "error" | "warn";
  entity: string;
  field?: string;
  recordId?: string;
  transitionId?: string;
  message: string;
  evidence: string;
}
export interface VaccineFixture {
  schema: typeof VACCINE_FIXTURE_SCHEMA;
  id: string;
  fileName: string;
  violationKind: TwinViolationKind;
  entity: string;
  summary: string;
  minimalSeedEntities: readonly SeedEntityRecord[];
  triggerTransitions: readonly TwinTransition[];
  expectedRejection: { kind: TwinViolationKind; entity: string; field?: string };
}
export interface DigitalTwinReport {
  schema: typeof TWIN_REPORT_SCHEMA;
  graph: string;
  simulatedAt: string;
  ok: boolean;
  summary: {
    entitiesChecked: number;
    seedRowsChecked: number;
    transitionsExecuted: number;
    duplicateKeyViolations: number;
    unreachableStates: number;
    unseenTransitions: number;
    policyViolations: number;
    invariantViolations: number;
    transitionCoveragePct: number;
  };
  stateMachineCoverage: readonly {
    entity: string;
    field: string;
    declaredStates: readonly string[];
    reachableStates: readonly string[];
    unreachableStates: readonly string[];
    totalReachableTransitions: number;
    exercisedTransitions: readonly string[];
    unseenTransitions: readonly string[];
    coveragePct: number;
  }[];
  violations: readonly TwinViolation[];
  vaccines: readonly VaccineFixture[];
}

type Ex = { field?: string; recordId?: string; transitionId?: string };
type Ctx = {
  g: Graph;
  em: Map<string, Spec>;
  tm: Map<string, Map<string, TierPlan>>;
  uqs: readonly UniqueConstraintSpec[];
  invs: NonNullable<TwinSimOptions["invariants"]>;
  st: Map<string, SeedEntityRecord[]>;
  pk: Map<string, SeedEntityRecord>;
  ui: Map<string, Map<string, SeedEntityRecord>>;
  sms: Map<string, StateMachineSpec>;
  seen: Map<string, Set<string>>;
  fail: (
    k: TwinViolationKind,
    e: string,
    msg: string,
    ev: string,
    seeds?: readonly SeedEntityRecord[],
    txs?: readonly TwinTransition[],
    x?: Ex,
  ) => void;
};

const r2 = (n: number): number => Math.round(n * 100) / 100;
const slug = (s: string): string => s.toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
const pkOf = (e: string, t: string, id: string): string => `${e}\u001f${t}\u001f${id}`;
const uqK = (r: SeedEntityRecord, u: UniqueConstraintSpec): string | null => {
  const p: string[] = (u.scopeByTenant ?? true) ? [r.tenantId] : [];
  for (const f of u.fields) {
    const v = r.values[f];
    if (v === undefined || v === null) return null;
    p.push(u.caseInsensitive ? String(v).trim().toLowerCase() : String(v));
  }
  return p.join("\u001f");
};
const syncUq = (c: Ctx, r: SeedEntityRecord, set: boolean): void => {
  for (const u of c.uqs)
    if (u.entity === r.entity) {
      const i = c.ui.get(`${u.entity}:${u.name}`),
        k = uqK(r, u);
      if (i && k !== null) {
        if (set) i.set(k, r);
        else if (i.get(k)?.id === r.id) i.delete(k);
      }
    }
};

function chkF(f: FieldSpec, v: Scalar | undefined): string | null {
  if (v === undefined) return f.required && !f.generated && f.default === undefined ? `${f.name} req` : null;
  if (v === null) return f.nullable ? null : `${f.name} null`;
  if (f.type === "int" || f.type === "bigint") {
    if (typeof v !== "number" || !Number.isInteger(v)) return `${f.name} int`;
    return inBounds(f, v) ? null : `${f.name} int`;
  }
  if (f.type === "float") return typeof v === "number" && Number.isFinite(v) ? null : `${f.name} float`;
  if (f.type === "bool") return typeof v === "boolean" ? null : `${f.name} bool`;
  if (f.type === "enum") return typeof v === "string" && (f.values ?? []).includes(v) ? null : `${f.name} enum`;
  return typeof v === "string" && inBounds(f, v.length) ? null : `${f.name} str`;
}

function inBounds(f: FieldSpec, value: number): boolean {
  if (f.min !== undefined && value < f.min) return false;
  if (f.max !== undefined && value > f.max) return false;
  return true;
}

function scOk(s: ScopeSpec, r: SeedEntityRecord, tx: TwinTransition, pk: string): boolean {
  if (r.tenantId !== tx.tenantId) return false;
  if (!s.column) return true;
  const v = s.column === pk ? r.id : r.values[s.column];
  if (s.op === "flag") return v === s.flag;
  if (s.op === "eq")
    return s.claim === "subject_id"
      ? tx.subjectId !== undefined && v === tx.subjectId
      : s.claim === "team_id" && tx.teamId !== undefined && v === tx.teamId;
  return s.op === "in" && s.claim === "assigned_ids" && typeof v === "string" && (tx.assignedIds ?? []).includes(v);
}

function runInvs(c: Ctx, rows: readonly SeedEntityRecord[], tx?: TwinTransition): void {
  const snap = new Map([...c.st.entries()].map(([k, v]) => [k, [...v]] as const));
  for (const r of rows)
    for (const inv of c.invs)
      if (inv.entity === r.entity) {
        const m = inv.check(r, snap);
        if (m !== null)
          c.fail("INVARIANT_VIOLATION", r.entity, `${inv.id}: ${m}`, inv.description, [r], tx ? [tx] : [], {
            recordId: r.id,
            ...(tx ? { transitionId: tx.id } : {}),
          });
      }
}

function loadSeeds(c: Ctx, seeds: readonly SeedEntityRecord[]): void {
  for (const r of seeds) {
    const sp = c.em.get(r.entity);
    if (!sp) {
      c.fail("INVARIANT_VIOLATION", r.entity, `unknown ${r.entity}`, r.id, [r], [], { recordId: r.id });
      continue;
    }
    const pk = pkOf(r.entity, r.tenantId, r.id);
    const dup = c.pk.get(pk);
    if (dup) {
      c.fail("DUPLICATE_UNIQUE_KEY", r.entity, `dup PK ${r.id}`, `pk_${r.entity}`, [dup, r], [], {
        field: sp.primaryKey,
        recordId: r.id,
      });
      continue;
    }
    c.pk.set(pk, r);
    for (const u of c.uqs)
      if (u.entity === r.entity) {
        const i = c.ui.get(`${u.entity}:${u.name}`);
        const k = uqK(r, u);
        if (i && k !== null) {
          const h = i.get(k);
          if (h)
            c.fail("DUPLICATE_UNIQUE_KEY", r.entity, `unique ${u.name}`, u.name, [h, r], [], {
              field: u.fields.join(","),
              recordId: r.id,
            });
          else i.set(k, r);
        }
      }
    for (const f of sp.fields)
      if (f.name !== sp.primaryKey) {
        const e = chkF(f, r.values[f.name]);
        if (e)
          c.fail("INVARIANT_VIOLATION", r.entity, e, String(r.values[f.name] ?? null), [r], [], {
            field: f.name,
            recordId: r.id,
          });
      }
    c.st.get(r.entity)?.push(r);
  }
  for (const [ent, rows] of c.st.entries()) {
    const sp = c.em.get(ent);
    if (sp)
      for (const r of rows)
        for (const rel of sp.relations) {
          const rv = r.values[rel.field];
          const ex: Ex = { field: rel.field, recordId: r.id };
          if (rv === undefined || rv === null) {
            if (!rel.nullable) c.fail("FOREIGN_KEY_VIOLATION", ent, `null FK ${rel.field}`, rel.parent, [r], [], ex);
            continue;
          }
          const pid = String(rv);
          if (c.pk.has(pkOf(rel.parent, r.tenantId, pid))) continue;
          const fp = (c.st.get(rel.parent) ?? []).find((p) => p.id === pid);
          if (fp)
            c.fail("CROSS_TENANT_REF",
              ent,
              `cross-tenant ${ent}->${rel.parent}`,
              `${r.tenantId}!=${fp.tenantId}`,
              [fp, r],
              [],
              ex,
            );
          else
            c.fail("FOREIGN_KEY_VIOLATION",
              ent,
              `missing FK ${rel.parent}.${pid}`,
              `${rel.parent}:${pid}`,
              [r],
              [],
              ex,
            );
        }
  }
  runInvs(c, [...c.st.values()].flat());
}

function chkWrite(
  c: Ctx,
  sp: Spec,
  tp: TierPlan,
  sc: ScopeSpec,
  flds: readonly string[],
  tx: TwinTransition,
  vals: Readonly<Record<string, Scalar>>,
  prev: SeedEntityRecord | undefined,
  next: SeedEntityRecord,
): boolean {
  let ok = true;
  const pA = prev ? [prev] : [];
  const seed = prev ? [prev] : [next];
  function bad(
    k: TwinViolationKind,
    msg: string,
    ev: string,
    field: string,
    s: readonly SeedEntityRecord[] = pA,
  ): void {
    ok = false;
    c.fail(k, tx.entity, msg, ev, s, [tx], { field, recordId: tx.recordId, transitionId: tx.id });
  }
  const entries = Object.entries(vals);
  for (const [k, v] of entries) {
    const fs = sp.fields.find((f) => f.name === k);
    if (!fs) {
      bad("INVARIANT_VIOLATION", `unknown ${k}`, k, k);
      continue;
    }
    if (fs.generated || !flds.includes(k) || !mayAccess(tp.tier, fs.tag, sc)) {
      bad("POLICY_VIOLATION", `${tx.tier} denied ${k}`, `${tx.tier}:${k}`, k, seed);
      continue;
    }
    const e = chkF(fs, v);
    if (e) bad("INVARIANT_VIOLATION", e, String(v), k, seed);
  }
  if (!ok) return false;
  if (tx.action === "create" && prev) {
    bad("DUPLICATE_UNIQUE_KEY", `PK dup ${tx.recordId}`, `pk_${tx.entity}`, sp.primaryKey);
    return false;
  }
  for (const u of c.uqs)
    if (u.entity === tx.entity) {
      const i = c.ui.get(`${u.entity}:${u.name}`);
      const k = uqK(next, u);
      const own = i && k !== null ? i.get(k) : undefined;
      if (own && own.id !== next.id)
        bad("DUPLICATE_UNIQUE_KEY", `tx ${tx.id} dup ${u.name}`, u.name, u.fields.join(","), [own, ...pA]);
    }
  if (!ok) return false;
  for (const [k, v] of entries) {
    const smK = `${tx.entity}.${k}`;
    const sm = c.sms.get(smK);
    if (!sm || typeof v !== "string") continue;
    const cur = prev?.values[k];
    const from = typeof cur === "string" ? cur : tx.fromState;
    if (tx.fromState !== undefined && typeof cur === "string" && tx.fromState !== cur) {
      bad("INVALID_TRANSITION", `stale ${tx.fromState}`, `${cur}!=${tx.fromState}`, k);
      continue;
    }
    if (from === undefined || from === v) continue;
    const rule = sm.transitions.find((r) => r.from === from && r.to === v);
    if (!rule) {
      bad("FORBIDDEN_TRANSITION", `illegal ${from}->${v}`, `${from}->${v}`, k);
      continue;
    }
    if (rule.allowedTiers && !rule.allowedTiers.includes(tx.tier)) {
      bad("POLICY_VIOLATION", `${tx.tier} denied ${from}->${v}`, rule.allowedTiers.join(","), k);
      continue;
    }
    c.seen.get(smK)?.add(`${from}->${v}`);
  }
  return ok;
}

function replayTx(c: Ctx, tx: TwinTransition): void {
  const sp = c.em.get(tx.entity);
  const tp = c.tm.get(tx.entity)?.get(tx.tier);
  const ex: Ex = { recordId: tx.recordId, transitionId: tx.id };
  if (!sp || !tp) {
    c.fail("POLICY_VIOLATION", tx.entity, "unknown entity/tier", `${tx.entity}:${tx.tier}`, [], [tx], ex);
    return;
  }
  const gr = tp.grants[tx.action];
  const pk = pkOf(tx.entity, tx.tenantId, tx.recordId);
  const prev = c.pk.get(pk);
  if (!gr) {
    c.fail("POLICY_VIOLATION",
      tx.entity,
      `${tx.tier} denied ${tx.action}`,
      `${tx.tier}:${tx.action}`,
      prev ? [prev] : [],
      [tx],
      ex,
    );
    return;
  }
  if (tx.action !== "create" && !prev) {
    c.fail("INVARIANT_VIOLATION", tx.entity, `missing ${tx.recordId}`, tx.recordId, [], [tx], ex);
    return;
  }
  const vals: Record<string, Scalar> = {
    ...tx.values,
    ...(tx.field && tx.toState !== undefined ? { [tx.field]: tx.toState } : {}),
  };
  const next: SeedEntityRecord = prev
    ? { ...prev, values: { ...prev.values, ...vals } }
    : { entity: tx.entity, id: tx.recordId, tenantId: tx.tenantId, values: vals };
  const sc = gr.scopes
    .map((n) => sp.scopes.find((s) => s.name === n))
    .find((s): s is ScopeSpec => s !== undefined && scOk(s, prev ?? next, tx, sp.primaryKey));
  if (!sc) {
    c.fail("POLICY_VIOLATION",
      tx.entity,
      `${tx.tier} failed scope`,
      tx.subjectId ?? "none",
      prev ? [prev] : [next],
      [tx],
      ex,
    );
    return;
  }
  const list = c.st.get(tx.entity) ?? [];
  const idx = prev ? list.findIndex((r) => r.id === prev.id && r.tenantId === prev.tenantId) : -1;
  if (tx.action === "create" || tx.action === "update") {
    if (!chkWrite(c, sp, tp, sc, gr.fields, tx, vals, prev, next)) return;
    if (prev) {
      syncUq(c, prev, false);
      if (idx >= 0) list[idx] = next;
    } else list.push(next);
    c.pk.set(pk, next);
    syncUq(c, next, true);
    runInvs(c, [next], tx);
  } else if (tx.action === "delete" && prev) {
    c.pk.delete(pk);
    syncUq(c, prev, false);
    if (idx >= 0) list.splice(idx, 1);
  }
}

function analyze(c: Ctx, sms: readonly StateMachineSpec[], minCov: number) {
  const reports: DigitalTwinReport["stateMachineCoverage"][number][] = [],
    defT = c.g.tiers.find((t) => t.privileged)?.name ?? c.g.tiers[0]?.name ?? "owner";
  let tot = 0,
    hit = 0;
  for (const sm of sms) {
    const fs = c.em.get(sm.entity)?.fields.find((f) => f.name === sm.field);
    const decl = [
      ...new Set([...(fs?.values ?? []), ...sm.initialStates, ...sm.transitions.flatMap((t) => [t.from, t.to])]),
    ].toSorted();
    const adj = new Map<string, string[]>(),
      reach = new Set(sm.initialStates),
      q = [...sm.initialStates];
    for (const r of sm.transitions) {
      const l = adj.get(r.from) ?? [];
      l.push(r.to);
      adj.set(r.from, l);
    }
    while (q.length) {
      const cur = q.shift();
      if (cur !== undefined)
        for (const n of adj.get(cur) ?? [])
          if (!reach.has(n)) {
            reach.add(n);
            q.push(n);
          }
    }
    const reachableStates = decl.filter((s) => reach.has(s)),
      unreachableStates = decl.filter((s) => !reach.has(s));
    for (const u of unreachableStates)
      c.fail("UNREACHABLE_STATE", sm.entity, `state ${u} unreachable`, u, [], [], { field: sm.field });
    const rEdges = sm.transitions.filter((e) => {
      if (!reach.has(e.from)) {
        c.fail("UNREACHABLE_TRANSITION", sm.entity, `${e.from}->${e.to} unreachable`, `${e.from}->${e.to}`, [], [], {
          field: sm.field,
        });
        return false;
      }
      return true;
    });
    const seen = c.seen.get(`${sm.entity}.${sm.field}`) ?? new Set<string>(),
      keys = [...new Set(rEdges.map((e) => `${e.from}->${e.to}`))].toSorted();
    const exercised = keys.filter((k) => seen.has(k)),
      unseen = keys.filter((k) => !seen.has(k)),
      cov = keys.length ? r2((exercised.length / keys.length) * 100) : 100;
    tot += keys.length;
    hit += exercised.length;
    if (cov < minCov)
      for (const ek of unseen) {
        const [fromState = "", toState = ""] = ek.split("->"),
          seed = {
            entity: sm.entity,
            id: "00000000-0000-4000-8000-000000000001",
            tenantId: "tenant-vaccine",
            values: { [sm.field]: fromState },
          };
        c.fail(
          "UNTESTED_TRANSITION",
          sm.entity,
          `untested ${fromState}->${toState}`,
          ek,
          [seed],
          [
            {
              id: `probe-${slug(`${sm.entity}-${fromState}-${toState}`)}`,
              entity: sm.entity,
              recordId: seed.id,
              tenantId: seed.tenantId,
              tier: defT,
              action: "update",
              field: sm.field,
              fromState,
              toState,
              values: { [sm.field]: toState },
            },
          ],
          { field: sm.field },
        );
      }
    reports.push({
      entity: sm.entity,
      field: sm.field,
      declaredStates: decl,
      reachableStates,
      unreachableStates,
      totalReachableTransitions: keys.length,
      exercisedTransitions: exercised,
      unseenTransitions: unseen,
      coveragePct: cov,
    });
  }
  return { reports, pct: tot ? r2((hit / tot) * 100) : 100 };
}

export function simulateDigitalTwin(
  specOrGraph: Graph | Spec,
  seeds: readonly SeedEntityRecord[],
  txs: readonly TwinTransition[],
  opt: TwinSimOptions = {},
): DigitalTwinReport {
  const g: Graph =
    "entities" in specOrGraph
      ? specOrGraph
      : {
          name: specOrGraph.name,
          ident: specOrGraph.name.replaceAll("-", "_"),
          schema: specOrGraph.schema,
          tenant: specOrGraph.tenant,
          tiers: specOrGraph.tiers,
          entities: [specOrGraph],
        };
  const plan = buildPlan(g),
    violations: TwinViolation[] = [],
    vaccines: VaccineFixture[] = [];
  let seq = 0;
  const fail: Ctx["fail"] = (kind, entity, message, evidence, minSeeds = [], trig = [], x = {}) => {
    seq += 1;
    const id = `twin-${String(seq).padStart(3, "0")}`;
    violations.push({ id, kind, severity: "error", entity, message, evidence, ...x });
    vaccines.push({
      schema: VACCINE_FIXTURE_SCHEMA,
      id: `vaccine-${id}`,
      fileName: `vaccine-${slug(`${kind}-${entity}-${x.field ?? "graph"}-${seq}`)}.json`,
      violationKind: kind,
      entity,
      summary: message,
      minimalSeedEntities: minSeeds,
      triggerTransitions: trig,
      expectedRejection: { kind, entity, ...(x.field ? { field: x.field } : {}) },
    });
  };
  for (const ce of proveStatic(plan).violations)
    fail(
      "POLICY_VIOLATION",
      ce.entity,
      `${ce.check}: ${ce.message}`,
      ce.evidence,
      [],
      [],
      ce.field ? { field: ce.field } : {},
    );
  const smMap = new Map((opt.stateMachines ?? []).map((x) => [`${x.entity}.${x.field}`, x]));
  for (const e of g.entities)
    for (const f of e.fields) {
      const k = `${e.entity}.${f.name}`;
      if (f.type !== "enum" || !f.values || f.values.length < 2 || smMap.has(k)) continue;
      const init = typeof f.default === "string" ? f.default : (f.values[0] ?? ""),
        edges: { from: string; to: string }[] = [];
      for (const a of f.values) for (const b of f.values) if (a !== b) edges.push({ from: a, to: b });
      smMap.set(k, { entity: e.entity, field: f.name, initialStates: init ? [init] : [], transitions: edges });
    }
  const sms = [...smMap.values()].toSorted((a, b) => (`${a.entity}.${a.field}` < `${b.entity}.${b.field}` ? -1 : 1)),
    uqs = opt.uniqueConstraints ?? [];
  const ctx: Ctx = {
    g,
    em: new Map(g.entities.map((e) => [e.entity, e])),
    tm: new Map(plan.entities.map((p) => [p.spec.entity, new Map(p.tiers.map((t) => [t.tier.name, t]))])),
    uqs,
    invs: opt.invariants ?? [],
    st: new Map(g.entities.map((e) => [e.entity, []])),
    pk: new Map(),
    ui: new Map(uqs.map((u) => [`${u.entity}:${u.name}`, new Map()])),
    sms: smMap,
    seen: new Map(sms.map((m) => [`${m.entity}.${m.field}`, new Set<string>()])),
    fail,
  };
  loadSeeds(ctx, seeds);
  for (const tx of txs) replayTx(ctx, tx);
  const { reports: stateMachineCoverage, pct: transitionCoveragePct } = analyze(
    ctx,
    sms,
    opt.minTransitionCoveragePct ?? 100,
  );
  const cnt = (k: TwinViolationKind): number => violations.filter((v) => v.kind === k).length;
  return {
    schema: TWIN_REPORT_SCHEMA,
    graph: g.name,
    simulatedAt: opt.nowIso ?? "1970-01-01T00:00:00Z",
    ok: violations.length === 0,
    summary: {
      entitiesChecked: g.entities.length,
      seedRowsChecked: seeds.length,
      transitionsExecuted: txs.length,
      duplicateKeyViolations: cnt("DUPLICATE_UNIQUE_KEY"),
      unreachableStates: cnt("UNREACHABLE_STATE"),
      unseenTransitions: cnt("UNTESTED_TRANSITION"),
      policyViolations: cnt("POLICY_VIOLATION"),
      invariantViolations:
        cnt("INVARIANT_VIOLATION") +
        cnt("FOREIGN_KEY_VIOLATION") +
        cnt("CROSS_TENANT_REF") +
        cnt("INVALID_TRANSITION") +
        cnt("FORBIDDEN_TRANSITION"),
      transitionCoveragePct,
    },
    stateMachineCoverage,
    violations,
    vaccines,
  };
}
