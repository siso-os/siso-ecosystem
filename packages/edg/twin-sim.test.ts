import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSpecText } from "./compiler.ts";
import { parseGraph, type Graph, type Scalar } from "./spec.ts";
import {
  simulateDigitalTwin,
  TWIN_REPORT_SCHEMA,
  VACCINE_FIXTURE_SCHEMA,
  type SeedEntityRecord,
  type StateMachineSpec,
  type TwinTransition,
  type UniqueConstraintSpec,
} from "./twin-sim.ts";

const NOW = "2026-12-13T12:00:00Z",
  CAFE = readFileSync(new URL("./examples/cafe-ops.edg.json", import.meta.url), "utf8");
const u = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (entity: string, n: number, tenantId: string, values: Record<string, Scalar>): SeedEntityRecord => ({
  entity,
  id: u(n),
  tenantId,
  values,
});
const upd = (
  id: string,
  entity: string,
  n: number,
  tenantId: string,
  tier: string,
  rest: Partial<TwinTransition>,
): TwinTransition => ({ id, entity, recordId: u(n), tenantId, tier, action: "update", ...rest });
const tr = (from: string, to: string, allowedTiers?: string[]) =>
  allowedTiers ? { from, to, allowedTiers } : { from, to };
const VEH = "vehicle",
  DISP = "dispatcher",
  D = "dispatched",
  I = "idle",
  ST = "status";

const fleet = (): Graph =>
  parseGraph({
    edg: 2,
    name: "fleet-ops",
    schema: "fleet",
    tenant: "org_id",
    idempotency: true,
    audit: true,
    cursorPagination: true,
    pageSize: 50,
    tiers: { admin: "privileged", dispatcher: "", driver: "", anonymous: "anonymous" },
    entities: {
      vehicle: {
        path: "/vehicles",
        table: "vehicles",
        primaryKey: "id",
        fields: {
          id: "uuid public generated",
          plate_number: "text internal required max=16",
          status: "enum internal default=idle values=idle|dispatched|maintenance|retired|orphaned_state",
          assigned_driver_id: "uuid internal nullable",
          odo_minor: "bigint minor_money default=0 min=0",
          tracker_secret: "text secret nullable",
        },
        scopes: { org: "", mine: "assigned_driver_id = claim:subject_id" },
        rules: [
          "allow admin * * @org",
          "allow dispatcher list,get id,plate_number,status,assigned_driver_id,odo_minor @org",
          "allow dispatcher create,update plate_number,status,assigned_driver_id,odo_minor @org",
          "allow driver list,get id,plate_number,status @mine",
          "allow driver update status @mine",
        ],
      },
      trip: {
        path: "/trips",
        table: "trips",
        primaryKey: "id",
        fields: {
          id: "uuid public generated",
          vehicle_id: "uuid internal required ref=vehicle",
          fare_minor: "bigint minor_money required min=0",
        },
        scopes: { org: "" },
        rules: ["allow admin * * @org", "allow dispatcher list,get id,vehicle_id,fare_minor @org", "allow dispatcher create vehicle_id,fare_minor @org"],
      },
    },
  });

const PLATE_UQ: UniqueConstraintSpec = {
  name: "uq_plate",
  entity: VEH,
  fields: ["plate_number"],
  caseInsensitive: true,
  scopeByTenant: true,
};
const VEH_SM: StateMachineSpec = {
  entity: VEH,
  field: ST,
  initialStates: [I],
  transitions: [
    tr(I, D, ["admin", DISP]),
    tr(D, I, ["admin", DISP, "driver"]),
    tr(I, "maintenance", ["admin", DISP]),
    tr("maintenance", I, ["admin"]),
    tr(I, "retired", ["admin"]),
    tr("orphaned_state", "retired", ["admin"]),
  ],
};

test("twin-sim AC-02: catches duplicate plates pre-DB (case-insensitive) and emits 2-row vaccines", () => {
  const seeds = [
    row(VEH, 1, "t1", { plate_number: "AB-123", status: I, odo_minor: 100 }),
    row(VEH, 2, "t1", { plate_number: "ab-123", status: I, odo_minor: 200 }),
    row(VEH, 3, "t2", { plate_number: "AB-123", status: I, odo_minor: 300 }),
  ];
  const rep = simulateDigitalTwin(
    fleet(),
    seeds,
    [
      {
        id: "tx-dup",
        entity: VEH,
        recordId: u(4),
        tenantId: "t1",
        tier: DISP,
        action: "create",
        values: { plate_number: "AB-123", status: I, odo_minor: 50 },
      },
    ],
    {
      nowIso: NOW,
      uniqueConstraints: [PLATE_UQ],
      minTransitionCoveragePct: 0,
      stateMachines: [{ entity: VEH, field: ST, initialStates: [I], transitions: [tr(I, D)] }],
    },
  );
  assert.deepEqual([rep.schema, rep.ok, rep.summary.duplicateKeyViolations], [TWIN_REPORT_SCHEMA, false, 2]);
  const vax = rep.vaccines.filter((v) => v.violationKind === "DUPLICATE_UNIQUE_KEY");
  assert.ok(
    vax.length === 2 &&
      vax[0]?.schema === VACCINE_FIXTURE_SCHEMA &&
      vax[0].minimalSeedEntities.length === 2 &&
      vax[1]?.triggerTransitions[0]?.id === "tx-dup",
  );
});

test("twin-sim AC-01: catches unreachable states/transitions and unseen coverage gaps with probe vaccines", () => {
  const rep = simulateDigitalTwin(
    fleet(),
    [row(VEH, 10, "t1", { plate_number: "XY-999", status: I, odo_minor: 0 })],
    [upd("tx-1", VEH, 10, "t1", DISP, { field: ST, fromState: I, toState: D })],
    { nowIso: NOW, stateMachines: [VEH_SM] },
  );
  assert.deepEqual(
    [rep.ok, rep.summary.unreachableStates, rep.summary.unseenTransitions, rep.summary.transitionCoveragePct],
    [false, 1, 4, 20],
  );
  assert.deepEqual(rep.stateMachineCoverage[0]?.unreachableStates, ["orphaned_state"]);
  assert.ok(rep.violations.some((v) => v.kind === "UNREACHABLE_TRANSITION"));
  const vax = rep.vaccines.filter((v) => v.violationKind === "UNTESTED_TRANSITION");
  assert.ok(
    vax.length === 4 && vax.every((v) => v.minimalSeedEntities.length === 1 && v.triggerTransitions.length === 1),
  );
});

test("twin-sim: policy, scope, illegal/stale transitions, cross-tenant/missing FK, float money, invariants", () => {
  const sm: StateMachineSpec = {
    entity: VEH,
    field: ST,
    initialStates: [I],
    transitions: [tr(I, D, ["admin", DISP]), tr(D, I, ["admin", DISP, "driver"])],
  };
  const seeds = [
    row(VEH, 101, "t1", { plate_number: "T1-A", status: I, assigned_driver_id: "drv-a", odo_minor: 500 }),
    row(VEH, 102, "t2", { plate_number: "T2-B", status: I, odo_minor: 100 }),
    row("trip", 201, "t1", { vehicle_id: u(102), fare_minor: 1500 }),
    row("trip", 202, "t1", { vehicle_id: u(999), fare_minor: 1000 }),
  ];
  const v = (id: string, tier: string, rest: Partial<TwinTransition>): TwinTransition =>
    upd(id, VEH, 101, "t1", tier, rest);
  const txs = [
    v("t1", "anonymous", { values: { status: D } }),
    v("t2", "driver", { subjectId: "drv-x", values: { status: D } }),
    v("t3", DISP, { values: { tracker_secret: "x" } }),
    v("t4", "admin", { field: ST, fromState: I, toState: "retired" }),
    v("t5", "driver", { subjectId: "drv-a", field: ST, fromState: I, toState: D }),
    v("t6", DISP, { field: ST, fromState: D, toState: I }),
    v("t7", DISP, { values: { odo_minor: 12.5 } }),
    v("t8", DISP, { field: ST, fromState: I, toState: D }),
    v("t9", "driver", { subjectId: "drv-a", field: ST, fromState: D, toState: I }),
  ];
  const rep = simulateDigitalTwin(fleet(), seeds, txs, {
    nowIso: NOW,
    stateMachines: [sm],
    invariants: [
      {
        id: "inv-fare",
        entity: "trip",
        description: "fare<=1200",
        check: (r) => (typeof r.values["fare_minor"] === "number" && r.values["fare_minor"] > 1200 ? "cap" : null),
      },
    ],
  });
  assert.deepEqual([rep.ok, rep.summary.transitionCoveragePct], [false, 100]);
  const kinds = new Set(rep.violations.map((x) => x.kind));
  for (const k of [
    "CROSS_TENANT_REF",
    "FOREIGN_KEY_VIOLATION",
    "POLICY_VIOLATION",
    "FORBIDDEN_TRANSITION",
    "INVALID_TRANSITION",
    "INVARIANT_VIOLATION",
  ] as const)
    assert.ok(kinds.has(k), k);
});

test("twin-sim: real cafe-ops.edg.json (100% clean) and single-Spec auto-discovery", () => {
  const cafe = parseSpecText(CAFE),
    roles = ["owner", "barista"];
  const sm: StateMachineSpec = {
    entity: "order",
    field: ST,
    initialStates: ["placed"],
    transitions: [
      tr("placed", "preparing", roles),
      tr("preparing", "ready", roles),
      tr("ready", "collected", roles),
      tr("placed", "cancelled", roles),
    ],
  };
  const seeds = [
    row("customer", 1, "c1", { display_name: "Ada", email: "ada@example.invalid", loyalty_minor: 500 }),
    row("order", 2, "c1", {
      customer_id: u(1),
      status: "placed",
      items_summary: "Coffee",
      total_minor: 450,
      currency: "GBP",
    }),
    row("order", 3, "c1", {
      customer_id: u(1),
      status: "placed",
      items_summary: "Tea",
      total_minor: 300,
      currency: "GBP",
    }),
  ];
  const o = (id: string, n: number, fromState: string, toState: string): TwinTransition =>
    upd(id, "order", n, "c1", "barista", { field: ST, fromState, toState });
  const rep = simulateDigitalTwin(
    cafe,
    seeds,
    [
      o("t1", 2, "placed", "preparing"),
      o("t2", 2, "preparing", "ready"),
      o("t3", 2, "ready", "collected"),
      o("t4", 3, "placed", "cancelled"),
      { id: "t5", entity: "order", recordId: u(3), tenantId: "c1", tier: "owner", action: "delete" },
    ],
    {
      nowIso: NOW,
      uniqueConstraints: [{ name: "uq_email", entity: "customer", fields: ["email"], caseInsensitive: true }],
      stateMachines: [sm],
    },
  );
  assert.deepEqual([rep.ok, rep.summary.transitionCoveragePct], [true, 100]);
  const orderSpec = cafe.entities.find((e) => e.entity === "order");
  assert.ok(orderSpec);
  const single = simulateDigitalTwin(orderSpec, [], [], { nowIso: NOW });
  assert.deepEqual([single.stateMachineCoverage.length, single.summary.unseenTransitions], [1, 20]);
});

const quietTwin = { minTransitionCoveragePct: 0, nowIso: NOW };
test("seed errors identify the offending row, exact evidence and minimal replay inputs", () => {
  const vehicle = row(VEH, 1, "a", { plate_number: "AB", status: I });
  const duplicate = row(VEH, 1, "a", { plate_number: "OTHER" });
  const unknown = row("unknown", 2, "a", {});
  const cross = row("trip", 3, "b", { vehicle_id: u(1), fare_minor: 1 });
  const missing = row("trip", 4, "a", { vehicle_id: u(99), fare_minor: 0 });
  const empty = row("trip", 5, "a", { vehicle_id: null, fare_minor: -1 });
  const samePlate = row(VEH, 6, "a", { plate_number: " ab " });
  const report = simulateDigitalTwin(fleet(), [vehicle, duplicate, unknown, cross, missing, empty, samePlate], [],
    { ...quietTwin, uniqueConstraints: [PLATE_UQ] });
  assert.deepEqual(report.violations.map(v => [v.kind, v.entity, v.recordId, v.field, v.message, v.evidence]), [
    ["DUPLICATE_UNIQUE_KEY", VEH, u(1), "id", "dup PK " + u(1), "pk_vehicle"],
    ["INVARIANT_VIOLATION", "unknown", u(2), undefined, "unknown unknown", u(2)],
    ["INVARIANT_VIOLATION", "trip", u(5), "vehicle_id", "vehicle_id null", "null"],
    ["INVARIANT_VIOLATION", "trip", u(5), "fare_minor", "fare_minor int", "-1"],
    ["DUPLICATE_UNIQUE_KEY", VEH, u(6), "plate_number", "unique uq_plate", "uq_plate"],
    ["CROSS_TENANT_REF", "trip", u(3), "vehicle_id", "cross-tenant trip->vehicle", "b!=a"],
    ["FOREIGN_KEY_VIOLATION", "trip", u(4), "vehicle_id", "missing FK vehicle." + u(99), "vehicle:" + u(99)],
    ["FOREIGN_KEY_VIOLATION", "trip", u(5), "vehicle_id", "null FK vehicle_id", VEH],
  ]);
  assert.deepEqual(report.vaccines.map(v => v.minimalSeedEntities),
    [[vehicle, duplicate], [unknown], [empty], [empty], [vehicle, samePlate], [vehicle, cross], [missing], [empty]]);
  assert.ok(report.vaccines.every(v => v.triggerTransitions.length === 0));
  assert.equal(report.vaccines[0]?.fileName, "vaccine-duplicate-unique-key-vehicle-id-1.json");
});

test("invariants inspect the seed snapshot and each accepted write, never a rejected write", () => {
  const initial = row(VEH, 1, "t", { plate_number: "FIRST", status: I, odo_minor: 1 });
  const other = row(VEH, 2, "t", { plate_number: "SECOND", status: I });
  const change = (id: string, values: Record<string, Scalar>, extra: Partial<TwinTransition> = {}) =>
    upd(id, VEH, 1, "t", DISP, { values, ...extra });
  const txs = [
    change("extra", { mystery: 1 }), change("protected", { tracker_secret: 123 }),
    change("float", { odo_minor: 1.25 }), change("existing", { plate_number: "X" }, { action: "create" }),
    change("taken", { plate_number: "SECOND" }), change("write", { plate_number: "THIRD", odo_minor: 3 }),
    upd("reuse", VEH, 2, "t", DISP, { values: { plate_number: "FIRST" } }),
  ];
  const snapshots: string[] = [];
  const report = simulateDigitalTwin(fleet(), [initial, other], txs, {
    ...quietTwin, uniqueConstraints: [PLATE_UQ], invariants: [{
      id: "limit", description: "meter limit", entity: VEH,
      check: (r, store) => {
        snapshots.push((store.get(VEH) ?? []).map(x => x.values["plate_number"]).join("/"));
        return r.id === u(1) ? "meter " + String(r.values["odo_minor"]) : null;
      },
    }],
  });
  assert.deepEqual(snapshots, ["FIRST/SECOND", "FIRST/SECOND", "THIRD/SECOND", "THIRD/FIRST"]);
  assert.deepEqual(report.violations.map(v => [v.transitionId, v.kind, v.message, v.evidence, v.field, v.recordId]), [
    [undefined, "INVARIANT_VIOLATION", "limit: meter 1", "meter limit", undefined, u(1)],
    ["extra", "INVARIANT_VIOLATION", "unknown mystery", "mystery", "mystery", u(1)],
    ["protected", "POLICY_VIOLATION", "dispatcher denied tracker_secret", "dispatcher:tracker_secret", "tracker_secret", u(1)],
    ["float", "INVARIANT_VIOLATION", "odo_minor int", "1.25", "odo_minor", u(1)],
    ["existing", "DUPLICATE_UNIQUE_KEY", "PK dup " + u(1), "pk_vehicle", "id", u(1)],
    ["taken", "DUPLICATE_UNIQUE_KEY", "tx taken dup uq_plate", "uq_plate", "plate_number", u(1)],
    ["write", "INVARIANT_VIOLATION", "limit: meter 3", "meter limit", undefined, u(1)],
  ]);
  assert.deepEqual(report.vaccines.map(v => v.triggerTransitions), [[], ...txs.slice(0, 6).map(x => [x])]);
  assert.deepEqual(report.vaccines[5]?.minimalSeedEntities, [other, initial]);
});

test("writes preserve the previous state on rejection and distinguish stale, illegal and denied transitions", () => {
  const initial = row(VEH, 1, "t", { plate_number: "A", assigned_driver_id: "d", status: I });
  const move = (id: string, rest: Partial<TwinTransition>) => upd(id, VEH, 1, "t", DISP, { field: ST, toState: D, ...rest });
  const txs = [
    move("denied", { tier: "driver", subjectId: "d" }), move("stale", { fromState: D }),
    move("bad", { toState: "orphaned_state" }), move("start", {}), move("same", {}),
    move("back", { toState: I, fromState: D }), move("absent", { tier: "missing" }),
    move("anon", { tier: "anonymous" }), move("other", { tenantId: "wrong" }),
  ];
  const report = simulateDigitalTwin(fleet(), [initial], txs, { ...quietTwin, stateMachines: [VEH_SM] });
  const violations = report.violations.filter(v => v.transitionId);
  assert.deepEqual(violations.map(v => [v.transitionId, v.kind, v.message, v.evidence]), [
    ["denied", "POLICY_VIOLATION", "driver denied idle->dispatched", "admin,dispatcher"],
    ["stale", "INVALID_TRANSITION", "stale dispatched", "idle!=dispatched"],
    ["bad", "FORBIDDEN_TRANSITION", "illegal idle->orphaned_state", "idle->orphaned_state"],
    ["absent", "POLICY_VIOLATION", "unknown entity/tier", "vehicle:missing"],
    ["anon", "POLICY_VIOLATION", "anonymous denied update", "anonymous:update"],
    ["other", "INVARIANT_VIOLATION", "missing " + u(1), u(1)],
  ]);
  assert.deepEqual(report.vaccines.slice(0, 6).map(v => v.minimalSeedEntities), [[initial], [initial], [initial], [], [initial], []]);
  assert.deepEqual(report.stateMachineCoverage[0]?.exercisedTransitions, ["dispatched->idle", "idle->dispatched"]);
});

test("bounds, required and nullable fields, finite floats and flag, team and list scopes", () => {
  const graph = parseGraph({
    edg: 2, name: "reading-log", schema: "log", tenant: "org_id", idempotency: true, audit: true,
    cursorPagination: true, pageSize: 50, tiers: { admin: "privileged", team: "", assigned: "", visible: "" },
    entities: { reading: {
      path: "/readings", table: "readings", primaryKey: "id",
      fields: {
        id: "uuid public generated", label: "text internal required min=2 max=4",
        level: "int internal required min=0 max=5", ratio: "float internal nullable",
        active: "bool public required", team_id: "uuid internal nullable",
      },
      scopes: { org: "", team: "team_id = claim:team_id", assigned: "id in claim:assigned_ids", visible: "active = true" },
      rules: ["allow admin * * @org", "allow team get id @team", "allow assigned get id @assigned", "allow visible get id @visible"],
    } },
  });
  const reading = (n: number, values: Record<string, Scalar>) => row("reading", n, "t", values);
  const good = reading(1, { label: "ab", level: 0, active: true, ratio: 1.25, team_id: u(7) });
  const upper = reading(2, { label: "abcd", level: 5, active: false, ratio: null, team_id: null });
  const get = (id: string, n: number, tier: string, extra: Partial<TwinTransition> = {}) =>
    upd(id, "reading", n, "t", tier, { action: "get", ...extra });
  const report = simulateDigitalTwin(graph, [good, upper], [
    get("t", 1, "team", { teamId: u(7) }), get("wrong", 1, "team", { teamId: u(8) }),
    get("a", 1, "assigned", { assignedIds: [u(1)] }), get("none", 1, "assigned"),
    get("on", 1, "visible"), get("off", 2, "visible"),
  ], quietTwin);
  assert.deepEqual(report.violations.map(v => [v.transitionId, v.message]), [
    ["wrong", "team failed scope"], ["none", "assigned failed scope"], ["off", "visible failed scope"],
  ]);
  const invalid = simulateDigitalTwin(graph, [
    reading(3, { label: "a", level: 6, active: "true", ratio: Number.POSITIVE_INFINITY }),
    reading(4, { label: "abcde", level: -1, active: null }), reading(5, {}),
  ], [], quietTwin);
  assert.deepEqual(invalid.violations.map(v => v.message), [
    "label str", "level int", "ratio float", "active bool", "label str", "level int", "active null",
    "label req", "level req", "active req",
  ]);
});

test("unique keys default to tenant isolation, exclude nulls and index successful writes", () => {
  const vehicle = (n: number, tenant: string, plate: string) =>
    row(VEH, n, tenant, { plate_number: plate, assigned_driver_id: null });
  const one = vehicle(1, "a", "first");
  const two = vehicle(2, "a", "second");
  const write = upd("write", VEH, 1, "a", DISP, { values: { plate_number: "new" } });
  const clash = upd("clash", VEH, 2, "a", DISP, { values: { plate_number: "new" } });
  const report = simulateDigitalTwin(fleet(), [one, two, vehicle(3, "b", "first")], [write, clash], {
    ...quietTwin, uniqueConstraints: [
      { name: "plate", entity: VEH, fields: ["plate_number"] },
      { name: "driver", entity: VEH, fields: ["assigned_driver_id"] },
    ],
  });
  assert.deepEqual(report.violations.map(v => v.message), ["tx clash dup plate"]);
  assert.deepEqual(report.vaccines[0]?.minimalSeedEntities, [vehicle(1, "a", "new"), two]);
  const long = simulateDigitalTwin(fleet(), [row("A".repeat(100), 1, "t", {})], [], quietTwin);
  assert.equal(long.vaccines[0]?.fileName, "vaccine-invariant-violation-" + "a".repeat(44) + ".json");
});
