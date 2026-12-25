// chaos.test.ts of a compiled graph, run on a real Postgres: every tier tries every act on another tenant's row, and a create is broken
// after each of its steps with everyStop. What it runs is chaos-runtime.ts; this file works out the statements and what must come back.
import { readFileSync } from "node:fs";
import type { Compiled } from "../compiler.ts";
import { createAutofill, emitPlatformSql, viewName } from "../emit-sql.ts";
import { EdgSpecError } from "../spec.ts";
import type { ActionGrant, FieldSpec, Plan, Spec, TierPlan } from "../spec.ts";
import type { ChaosPlan, Create, Probe } from "./chaos-runtime.ts";

/** Where the emitted file imports packages/db and packages/dst from. */
export interface ChaosImports { readonly db: string; readonly dst: string }

const RUNTIME = readFileSync(new URL("./chaos-runtime.ts", import.meta.url), "utf8").replace("../http-runtime.ts", "./handler.ts");
const VICTIM = "b0000000-0000-4000-8000-000000000000", ATTACKER = "a0000000-0000-4000-8000-000000000000", KEY = "c0000000-0000-4000-8000-000000000000";
/** Every part is an identifier of a parsed spec or a value of `sample`; nobody types one in. */
const sql = String.raw;

/** A value the column takes, and that every scope on the column admits for a caller whose claims are all KEY. */
function sample(spec: Spec, f: FieldSpec): string | number | boolean {
  const cannot = (why: string): never => { throw new EdgSpecError("EDG_CHAOS", `${spec.entity}.${f.name}: ${why}, so there is no row to test with`); };
  const scopes = spec.scopes.filter((s) => s.column === f.name);
  if (scopes.some((s) => s.claim !== undefined)) {
    return f.type === "uuid" || (f.type === "text" && (f.max ?? KEY.length) >= KEY.length) ? KEY : cannot("a claim it is compared with is a uuid");
  }
  switch (f.type) {
    case "uuid": return KEY;
    case "text": return "x".repeat(f.min ?? 1);
    case "int": case "bigint": return f.min ?? Math.min(0, f.max ?? 0);
    case "float": return 0;
    case "timestamptz": return "2026-01-01T00:00:00Z";
    case "enum": return f.values?.find((v) => f.final?.includes(v) !== true) ?? cannot("every value is final");
    case "bool": return new Set(scopes.map((s) => s.flag)).size > 1 ? cannot("one scope wants true and another false") : scopes[0]?.flag ?? false;
    default: return cannot("its type is unknown");
  }
}
const value = (spec: Spec, f: FieldSpec): string => { const v = sample(spec, f); return typeof v === "string" ? `'${v}'` : String(v); };
/** A row of the victim. */
function insert(spec: Spec, fields: readonly FieldSpec[]): string {
  const names = [spec.tenant, ...fields.map((f) => f.name)], values = [`'${VICTIM}'`, ...fields.map((f) => value(spec, f))];
  return sql`INSERT INTO ${spec.table} (${names.join(", ")}) VALUES (${values.join(", ")})`;
}
const named = (spec: Spec, names: readonly string[]): readonly FieldSpec[] => spec.fields.filter((f) => names.includes(f.name));
/** The columns a create fills: what the caller sends and what the session adds. */
const filled = (spec: Spec, g: ActionGrant): readonly FieldSpec[] => named(spec, [...g.fields, ...createAutofill(spec, g).map((a) => a.field)]);

function probes(spec: Spec, { role, tier, grants, read }: TierPlan): readonly Probe[] {
  const probe = (act: string, text: string, refused: Probe["refused"], open: boolean): Probe => ({ act, tier: tier.name, role, sql: text, refused, open });
  /** An act the tier may do to rows it is given: none of another tenant's is. Any other is refused outright, whoever asks. */
  const onRows = (act: string, granted: boolean, text: string): Probe => probe(act, text, granted ? "0" : "42501", granted);
  const reads = read.length > 0, { create, update } = grants;
  const set = update === undefined ? [`${spec.primaryKey} = '${KEY}'`] : named(spec, update.fields).map((f) => `${f.name} = ${value(spec, f)}`);
  return [
    onRows("reads the table", reads, sql`SELECT ${reads ? read.join(", ") : spec.primaryKey} FROM ${spec.table}`),
    ...(reads ? [onRows("reads its view", true, sql`SELECT * FROM ${viewName(spec, tier.name)}`)] : []),
    probe("adds a row", insert(spec, create === undefined ? [] : filled(spec, create)), "42501", create !== undefined),
    onRows("changes the rows", update !== undefined, sql`UPDATE ${spec.table} SET ${set.join(", ")}`),
    probe("moves the rows to its own tenant", sql`UPDATE ${spec.table} SET ${spec.tenant} = '${ATTACKER}'`, "42501", false),
    onRows("deletes the rows", grants.delete !== undefined, sql`DELETE FROM ${spec.table}`),
  ];
}

/** The first tier that can make a whole row. */
function createOf({ spec, tiers }: Plan, reset: string): Create | undefined {
  const whole = (g: ActionGrant): boolean => {
    const given = filled(spec, g);
    return spec.fields.every((f) => f.nullable || f.generated || (f.default ?? null) !== null || given.includes(f));
  };
  for (const { tier, grants: { create } } of tiers) {
    if (create === undefined || !whole(create)) continue;
    return {
      entity: spec.entity, path: spec.path, body: JSON.stringify(Object.fromEntries(named(spec, create.fields).map((f) => [f.name, sample(spec, f)]))),
      actor: { tier: tier.name, tenantId: VICTIM, subjectId: KEY, teamId: KEY, assignedIds: [KEY] }, reset,
      count: [sql`SELECT (SELECT count(*) FROM ${spec.table}) AS rows, (SELECT count(*) FROM app.audit_log) AS audited,`,
        "(SELECT count(*) FROM app.edg_idempotency WHERE status = 201) AS answered"].join(" "),
    };
  }
  return undefined;
}

export function chaosPlan({ plan: { entities } }: Compiled): ChaosPlan {
  const tables = entities.map((e) => e.spec.table).join(", ");
  /** Empty tables but for one row in each of the first `n`: an entity's parents all come before it. */
  const reset = (n: number): string =>
    [`TRUNCATE ${tables}, app.audit_log, app.edg_idempotency`, ...entities.slice(0, n).map(({ spec }) => insert(spec, spec.fields))].join("; ");
  return {
    victim: VICTIM, attacker: ATTACKER, key: KEY, reset: reset(entities.length),
    tables: entities.map(({ spec, tiers }) => ({ table: spec.table, probes: tiers.flatMap((t) => probes(spec, t)) })),
    creates: entities.flatMap((e, i) => createOf(e, reset(i)) ?? []),
  };
}

export function emitChaosTests(c: Compiled, imports: ChaosImports): string {
  const plan = chaosPlan(c);
  const unmade = c.graph.entities.map((e) => e.entity).filter((e) => !plan.creates.some((x) => x.entity === e));
  return `// GENERATED by edg-compile from ${c.graph.name}.edg.json (spec sha256 ${c.specSha256}). Do not edit.
// node --test chaos.test.ts, beside schema.sql, policies.sql and handler.ts. It starts a Postgres of its own and removes it.
// Not broken half way, because no tier can make a whole row of it: ${unmade.join(", ") || "none"}.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { findPoolPgBin, PgConn, TempCluster } from ${JSON.stringify(imports.db)};
import { everyStop } from ${JSON.stringify(imports.dst)};
import { createHandler } from "./handler.ts";

${RUNTIME}
// ===================== compiled graph: ${c.graph.name} =====================

const PLATFORM_SQL = ${JSON.stringify(emitPlatformSql())};
const PLAN: ChaosPlan = ${JSON.stringify(plan, null, 2)};
const cluster = new TempCluster(findPoolPgBin());
const connect: Connect = () => PgConn.connect({ socketDir: cluster.socketDir, port: cluster.port, user: "postgres", database: "postgres" });
const beside = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");

before(async () => {
  cluster.start();
  await using(connect, async (db) => { for (const text of [PLATFORM_SQL, beside("./schema.sql"), beside("./policies.sql")]) await db.query(text); });
});
after(() => { cluster.stop(); });

for (const t of PLAN.tables) {
  test(\`\${t.table}: another tenant can neither read nor write\`, async () => { assert.deepEqual(await crossTenant(connect, PLAN, t), []); });
}
for (const c of PLAN.creates) {
  test(\`\${c.entity}: one row, one audit line and one answer, wherever the server stops\`, async () => {
    await everyStop(oneRow(connect, createHandler, c), { breaks: 1 });
  });
}
`;
}
