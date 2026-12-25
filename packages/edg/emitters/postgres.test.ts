// The emitted chaos tests and the planned migration on a real Postgres 16, each shown to go red on a fault that was put in.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { applyPgMigrations, findPoolPgBin, PgConn, TempCluster } from "../../db/index.ts";
import type { PgMigrationClient } from "../../db/index.ts";
import { everyStop } from "../../dst/index.ts";
import { extractSlice } from "../emit-http.ts";
import type { GraphSlice } from "../http-runtime.ts";
import { compile, createGraphHandler, emitAll, emitPlatformSql, planAlter } from "../index.ts";
import type { Compiled } from "../index.ts";
import { crossTenant, oneRow } from "./chaos-runtime.ts";
import type { ChaosPlan, Connect } from "./chaos-runtime.ts";
import { chaosPlan } from "./chaos-tests.ts";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const [CAFE, LAB, BEFORE] = [read("../examples/cafe-ops.edg.json"), read("fixtures/lab-kit.edg.json"), read("fixtures/cafe-ops-before.edg.json")];
const IMPORTS = {
  db: new URL("../../db/index.ts", import.meta.url).href, dst: new URL("../../dst/index.ts", import.meta.url).href,
};
const isSlice = (v: unknown): v is GraphSlice => typeof v === "object" && v !== null && "entities" in v && "shared" in v;

/** Every definition and every grant in one schema, each as a line, so two databases can be held side by side. */
const CATALOG = `SELECT line FROM (
  SELECT concat_ws(' ', a.attrelid::regclass, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) AS line
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE c.relnamespace = 'cafe'::regnamespace AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL SELECT concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = 'cafe'::regnamespace
  UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'cafe'
  UNION ALL SELECT p::text FROM pg_policies p WHERE schemaname = 'cafe'
  UNION ALL SELECT concat_ws(' ', viewname, definition) FROM pg_views WHERE schemaname = 'cafe'
  UNION ALL SELECT concat_ws(' ', relname, relrowsecurity, relforcerowsecurity, reloptions) FROM pg_class WHERE relnamespace = 'cafe'::regnamespace
  UNION ALL SELECT concat_ws(' ', table_name, column_name, grantee, privilege_type) FROM information_schema.column_privileges WHERE table_schema = 'cafe'
  UNION ALL SELECT concat_ws(' ', table_name, grantee, privilege_type) FROM information_schema.table_privileges WHERE table_schema = 'cafe'
  UNION ALL SELECT concat_ws(' ', nspname, acl.grantee::regrole, acl.privilege_type) FROM pg_namespace, aclexplode(nspacl) acl WHERE nspname = 'cafe'
) AS lines ORDER BY line`;

describe("on a real Postgres 16", () => {
  let cluster: TempCluster | undefined;
  const open = (database: string, user = "postgres"): Promise<PgConn> => {
    assert.ok(cluster !== undefined);
    return PgConn.connect({ socketDir: cluster.socketDir, port: cluster.port, user, database });
  };
  const run = async (database: string, ...texts: readonly string[]): Promise<void> => {
    const db = await open(database);
    try { for (const text of texts) await db.query(text); } finally { await db.close(); }
  };
  const all = async (database: string, text: string): Promise<(readonly (string | null)[])[]> => {
    const db = await open(database);
    try { return (await db.query(text)).rows; } finally { await db.close(); }
  };
  const database = async (name: string, c: Compiled): Promise<Connect> => {
    await run("postgres", `CREATE DATABASE ${name}`);
    await run(name, emitPlatformSql(), c.sql.schemaSql, c.sql.policySql);
    return () => open(name);
  };
  const wrongIn = async (connect: Connect, plan: ChaosPlan): Promise<string[]> => {
    const out: string[] = [];
    for (const t of plan.tables) out.push(...await crossTenant(connect, plan, t));
    return out;
  };
  before(() => { cluster = new TempCluster(findPoolPgBin()); cluster.start(); });
  after(() => { cluster?.stop(); });

  it("crossTenant finds nothing in what is emitted, and names each hole that is cut into it", async () => {
    const lab = compile(LAB), cafe = compile(CAFE), plan = chaosPlan(cafe), connect = await database("chaos_cafe", cafe);
    assert.deepEqual(await wrongIn(await database("chaos_lab", lab), chaosPlan(lab)), []);
    assert.deepEqual(await wrongIn(connect, plan), []);
    await run("chaos_cafe", "ALTER POLICY barista_select ON cafe.orders USING (true)", "GRANT UPDATE (cafe_id) ON cafe.orders TO edg_cafe_ops_owner",
      "REVOKE SELECT ON cafe.customers__customer FROM edg_cafe_ops_customer");
    assert.deepEqual(await wrongIn(connect, plan), [
      "cafe.customers: edg_cafe_ops_customer of another tenant reads its view: 42501, not 0",
      "cafe.customers: edg_cafe_ops_customer of no tenant reads its view: 42501, not 0",
      "cafe.customers: edg_cafe_ops_customer of its own tenant reads its view: 42501, not 1",
      "cafe.orders: edg_cafe_ops_owner of another tenant moves the rows to its own tenant: 0, not 42501",
      "cafe.orders: edg_cafe_ops_owner of no tenant moves the rows to its own tenant: 0, not 42501",
      "cafe.orders: edg_cafe_ops_barista of another tenant reads the table: 1, not 0",
      "cafe.orders: edg_cafe_ops_barista of no tenant reads the table: 1, not 0",
      "cafe.orders: edg_cafe_ops_barista of another tenant reads its view: 1, not 0",
      "cafe.orders: edg_cafe_ops_barista of no tenant reads its view: 1, not 0",
    ]);
  });

  it("oneRow goes red on a server that forgets the key, and on one that does not create", async () => {
    const lab = compile(LAB), slice = extractSlice(lab.http.source), [create] = chaosPlan(lab).creates, connect = await database("chaos_twice", lab);
    assert.ok(isSlice(slice) && create !== undefined);
    let started = 0;
    const forgets: Parameters<typeof oneRow>[1] = (deps) => {
      const handler = createGraphHandler(slice, deps), key = String(++started);
      return (req) => handler({ ...req, headers: { "idempotency-key": key } });
    };
    await assert.rejects(everyStop(oneRow(connect, forgets, create), { breaks: 1 }), /one sample was asked for: 2 rows, 2 audited, 2 answered/);
    let open = 0;
    const counted: Connect = async () => {
      const db = await connect();
      open += 1;
      return { query: (q) => db.query(q), queryObjects: (q, params) => db.queryObjects(q, params), close: () => { open -= 1; return db.close(); } };
    };
    const refusing = oneRow(counted, (deps) => createGraphHandler(slice, deps), { ...create, path: "/samplez" });
    await assert.rejects(everyStop(refusing, { breaks: 1 }), /POST \/samplez answered 404: \{"error"/);
    assert.equal(open, 0, "a connection left open keeps the test process alive");
  });

  it("chaos.test.ts runs as it is emitted: every table and every create of cafe-ops", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "edg-chaos-")), files = emitAll(CAFE, { imports: IMPORTS });
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    for (const [name, text] of files) writeFileSync(join(dir, name), text);
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "chaos.test.ts"], { cwd: dir, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.stdout.match(/^ok .*$/gm), [
      "ok 1 - cafe.customers: another tenant can neither read nor write", "ok 2 - cafe.orders: another tenant can neither read nor write",
      "ok 3 - customer: one row, one audit line and one answer, wherever the server stops",
      "ok 4 - order: one row, one audit line and one answer, wherever the server stops",
    ]);
  });

  const LOST = ["cafe.vouchers", "cafe.customers.visits", "cafe.orders.voucher_id"];
  const migrate = async (name: string, prev: string, next: string, allowDestructive: readonly string[] = []): Promise<void> => {
    const db = await open(name), { sql } = planAlter(prev, next, { allowDestructive });
    const client: PgMigrationClient = {
      query: async (text, params) => ({ rows: params === undefined ? (await db.query(text), []) : await db.queryObjects(text, params.map(String)) }),
    };
    try { await applyPgMigrations(client, "cafe", [{ version: "0001", sql, allowDestructive: allowDestructive.length > 0 }]); } finally { await db.close(); }
  };

  it("a migrated database is the one the next spec makes, both ways, and it keeps its rows", async () => {
    const before = compile(BEFORE), cafe = compile(CAFE);
    await database("fresh_before", before);
    await database("fresh_cafe", cafe);
    await database("forwards", before);
    await database("back", cafe);
    const [old, now] = [await all("fresh_before", CATALOG), await all("fresh_cafe", CATALOG)];
    assert.notDeepEqual(old, now);

    await run("forwards", `DO $$ DECLARE t uuid := gen_random_uuid(); BEGIN
      INSERT INTO cafe.vouchers (cafe_id, id, code) VALUES (t, t, 'TEN');
      INSERT INTO cafe.customers (cafe_id, id, display_name, phone, visits) VALUES (t, t, 'Ann', '1', 7);
      INSERT INTO cafe.orders (cafe_id, customer_id, voucher_id, items_summary, total_minor) VALUES (t, t, t, 'tea', 250);
    END $$`);
    await assert.rejects(migrate("forwards", BEFORE, CAFE, LOST), /loyalty_minor/, "one customer has no loyalty_minor, and it is required now");
    assert.deepEqual(await all("forwards", CATALOG), old, "a migration that fails changes nothing");
    await run("forwards", "UPDATE cafe.customers SET loyalty_minor = 3");
    await migrate("forwards", BEFORE, CAFE, LOST);
    assert.deepEqual(await all("forwards", CATALOG), now);
    const rows = "SELECT display_name, phone, loyalty_minor, status, currency, total_minor FROM cafe.customers c JOIN cafe.orders o ON o.customer_id = c.id";
    assert.deepEqual(await all("forwards", rows), [["Ann", "1", "3", "placed", "EUR", "250"]]);

    await migrate("back", CAFE, BEFORE, ["cafe.orders.pickup_note"]);
    assert.deepEqual(await all("back", CATALOG), old);
  });
});
