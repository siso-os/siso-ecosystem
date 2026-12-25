// What a graph compiles to beside its SQL and handler: the contracts are held against the handler that answers the calls, the statements of
// the chaos tests and of the migration against what they must say. postgres.test.ts runs them.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { extractSlice } from "../emit-http.ts";
import type { GraphSlice } from "../http-runtime.ts";
import {
  compile, contractProblems, createGraphHandler, EdgSpecError, emitAll, emitMcpTools, emitOpenApi, planAlter, staleFiles,
} from "../index.ts";
import type { Compiled } from "../index.ts";
import { chaosPlan, emitChaosTests } from "./chaos-tests.ts";

type Json = { [key: string]: unknown };
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (v: unknown, ...keys: readonly (string | number)[]): unknown => keys.reduce<unknown>((x, k) => {
  assert.ok(typeof x === "object" && x !== null, `nothing at ${String(k)}`);
  return Object.getOwnPropertyDescriptor(x, k)?.value;
}, v);
const obj = (v: unknown, ...keys: readonly (string | number)[]): Json => { const x = at(v, ...keys); assert.ok(isJson(x), keys.join(".")); return x; };
const parse = (text: string | undefined): unknown => { const v: unknown = JSON.parse(text ?? ""); return v; };

const CAFE = readFileSync(new URL("../examples/cafe-ops.edg.json", import.meta.url), "utf8");
/** Every field type and every kind of scope, on two tables. */
const LAB = readFileSync(new URL("fixtures/lab-kit.edg.json", import.meta.url), "utf8");
/** What cafe-ops was: a table, two columns, a tier and a unique key more; a column and a tier less; other checks, defaults and nulls. */
const BEFORE = readFileSync(new URL("fixtures/cafe-ops-before.edg.json", import.meta.url), "utf8");
/** A copy of a spec with some of it changed: `change` gets the graph and a way to an entity's fields. */
function edit(text: string, change: (graph: Json, fields: (entity: string) => Json) => void): string {
  const graph = parse(text);
  assert.ok(isJson(graph));
  change(graph, (entity) => obj(graph, "entities", entity, "fields"));
  return JSON.stringify(graph);
}
const field = (text: string, entity: string, name: string, dsl: string): string => edit(text, (_, fields) => { fields(entity)[name] = dsl; });
const refused = (code: string, why: RegExp) => (e: unknown): boolean => e instanceof EdgSpecError && e.code === code && why.test(e.message);
/** What the generated handler was built from. */
function sliceOf(c: Compiled): GraphSlice {
  const isSlice = (v: unknown): v is GraphSlice => isJson(v) && isJson(v["entities"]) && isJson(v["shared"]);
  const slice = extractSlice(c.http.source);
  assert.ok(isSlice(slice));
  return slice;
}
const IMPORTS = {
  db: new URL("../../db/index.ts", import.meta.url).href, dst: new URL("../../dst/index.ts", import.meta.url).href,
};

describe("openapi.json and mcp-tools.json", () => {
  const cafe = compile(CAFE), lab = compile(LAB), api = parse(emitOpenApi(lab)), tools = at(parse(emitMcpTools(lab)), "tools");
  const uuid = { type: "string", format: "uuid" }, key = { type: "string", minLength: 1, maxLength: 200, pattern: "^[\\x21-\\x7e]+$" };
  const internal = { "x-edg-sensitivity": "internal" };
  const writable = {
    bench: { type: ["string", "null"], format: "uuid", ...internal }, taken_by: { type: "string", ...internal },
    crew: { type: ["string", "null"], format: "uuid", ...internal }, state: { type: "string", enum: ["stored", "used", "lost"], ...internal },
    weight: { type: ["number", "null"], format: "double", ...internal },
    vials: { type: ["integer", "null"], format: "int32", minimum: 1, maximum: 9, ...internal },
    spare: { type: ["integer", "null"], format: "int32", maximum: -3, ...internal },
    seen_at: { type: ["string", "null"], format: "date-time", ...internal },
    kept: { type: "boolean", ...internal }, size: { type: ["string", "null"], enum: ["s", "m", null], ...internal },
  };
  const closed = { type: "object", additionalProperties: false };

  it("OpenAPI: only granted routes, and for each who may use it with which fields", () => {
    const routes = (doc: unknown): string[] => Object.entries(obj(doc, "paths")).flatMap(([path, ops]) => {
      assert.ok(isJson(ops));
      return Object.entries(ops).map(([method, op]) =>
        `${method} ${path} ${String(at(op, "operationId"))}: ${Object.keys(obj(op, "x-edg", "tiers")).join(" ")}`);
    });
    assert.deepEqual(routes(parse(emitOpenApi(cafe))), [
      "get /customers customer_list: owner barista customer", "post /customers customer_create: owner",
      "get /customers/{id} customer_get: owner barista customer", "patch /customers/{id} customer_update: owner customer",
      "delete /customers/{id} customer_delete: owner",
      "get /orders order_list: owner barista customer", "post /orders order_create: owner customer",
      "get /orders/{id} order_get: owner barista customer", "patch /orders/{id} order_update: owner barista", "delete /orders/{id} order_delete: owner",
    ]);
    assert.deepEqual(routes(api).slice(0, 2), ["get /benches bench_list: helper visitor", "get /benches/{id} bench_get: lead helper"]);
    assert.deepEqual(obj(api, "paths", "/samples/{id}", "patch", "x-edg"), {
      entity: "sample", table: "lab.samples", action: "update", tiers: {
        lead: { role: "edg_lab_kit_lead", writes: Object.keys(writable), reads: ["id", ...Object.keys(writable)] },
        helper: { role: "edg_lab_kit_helper", writes: ["state", "weight"], reads: ["id", "state", "weight"] },
      },
    });
    assert.deepEqual(obj(api, "paths", "/samples/{id}", "delete", "x-edg", "tiers"), { lead: { role: "edg_lab_kit_lead", writes: [], reads: [] } });
    assert.deepEqual(at(api, "paths", "/samples/{id}", "get", "x-edg", "tiers", "helper", "writes"), []);
  });

  it("OpenAPI: an operation in full, for a write, a list and a delete", () => {
    const meta = { ...closed, required: ["requestId", "nextCursor"], properties: { requestId: { type: "string" }, nextCursor: { type: ["string", "null"] } } };
    const reply = (data: unknown): Json =>
      ({ description: "Done.", content: { "application/json": { schema: { ...closed, required: ["data", "meta"], properties: { data, meta } } } } });
    const errors = (...statuses: readonly string[]): Json => Object.fromEntries(statuses.map((s) => [s, { $ref: `#/components/responses/${s}` }]));
    const { "x-edg": _, ...create } = obj(api, "paths", "/samples", "post");
    assert.deepEqual(create, {
      operationId: "sample_create", tags: ["sample"], summary: "POST /samples as lead, helper",
      parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: key }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SampleCreate" } } } },
      responses: { 201: reply({ $ref: "#/components/schemas/Sample" }), ...errors("401", "403", "409", "422", "428", "default") },
      security: [{ bearer: [] }],
    });
    const list = obj(api, "paths", "/benches", "get"), gone = obj(api, "paths", "/samples/{id}", "delete");
    assert.deepEqual(list["parameters"], [{ name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 20, default: 20 } }]);
    const benches = reply({ type: "array", items: { $ref: "#/components/schemas/Bench" } });
    assert.deepEqual(list["responses"], { 200: benches, ...errors("401", "403", "422", "default") });
    assert.deepEqual([list["security"], Object.hasOwn(list, "requestBody")], [[{ bearer: [] }, {}], false], "a visitor needs no token");
    assert.deepEqual(gone["responses"], { 200: reply({ type: "null" }), ...errors("401", "403", "404", "409", "422", "428", "default") });
    assert.deepEqual(gone["parameters"],
      [{ name: "id", in: "path", required: true, schema: uuid }, { name: "Idempotency-Key", in: "header", required: true, schema: key }]);
    const cafeList = at(parse(emitOpenApi(cafe)), "paths", "/orders", "get", "parameters");
    const cursor = { type: "string", description: "meta.nextCursor of the page before." };
    assert.deepEqual(at(cafeList, 1), { name: "cursor", in: "query", required: false, schema: cursor });
  });

  it("OpenAPI: the schemas, where a default is only said of a new row", () => {
    const schemas = obj(api, "components", "schemas"), text = { type: "string" };
    assert.deepEqual(schemas["SampleCreate"], { ...closed, properties: { ...writable, kept: { ...writable.kept, default: true } }, required: ["state"] });
    assert.deepEqual(schemas["SampleUpdate"], { ...closed, properties: writable, minProperties: 1 });
    assert.deepEqual(schemas["Bench"], { ...closed, description: "Each tier gets the fields it may read.", properties: {
      bench_id: { ...uuid, "x-edg-sensitivity": "public" }, label: { ...text, minLength: 2, maxLength: 40, "x-edg-sensitivity": "public" },
      open: { type: "boolean", "x-edg-sensitivity": "public" },
    } });
    assert.deepEqual(Object.keys(schemas), ["Bench", "Sample", "SampleCreate", "SampleUpdate", "EdgError"]);
    assert.deepEqual(schemas["EdgError"], { ...closed, required: ["error", "meta"], properties: {
      error: { ...closed, required: ["code", "message"], properties: { code: text, message: text, fields: { type: "object", additionalProperties: text } } },
      meta: { ...closed, required: ["requestId"], properties: { requestId: text } },
    } });
    assert.deepEqual(at(parse(emitOpenApi(cafe)), "components", "schemas", "OrderCreate", "properties", "total_minor"),
      { type: "integer", format: "int64", minimum: 0, description: "Money in integer minor units.", "x-edg-sensitivity": "minor_money" });
    const { responses, securitySchemes } = obj(api, "components");
    assert.deepEqual(securitySchemes, { bearer: { type: "http", scheme: "bearer" } });
    const content = { "application/json": { schema: { $ref: "#/components/schemas/EdgError" } } };
    assert.deepEqual(at(responses, "428"), { description: "A write needs an Idempotency-Key header.", content });
    assert.deepEqual([at(api, "openapi"), obj(api, "info")],
      ["3.1.0", { title: "lab-kit", version: lab.specSha256.slice(0, 12), "x-edg-spec-sha256": lab.specSha256 }]);
  });

  it("MCP: one tool per entity that reads and one that writes, none for what nobody may do, and never a credential", () => {
    assert.ok(Array.isArray(tools));
    assert.deepEqual(tools.map((t) => at(t, "name")), ["lab_kit_bench_read", "lab_kit_sample_read", "lab_kit_sample_write"]);
    const { _meta, ...write } = obj(tools, 2);
    assert.deepEqual(write, {
      name: "lab_kit_sample_write",
      description: "Change sample rows of lab-kit: create (lead, helper), update (lead, helper), delete (lead). The connection says who is calling, "
        + "so never pass a credential. After a lost answer send the same call with the same idempotency_key. create needs state.",
      inputSchema: { ...closed, required: ["action", "idempotency_key"], properties: {
        action: { type: "string", enum: ["create", "update", "delete"] }, id: { ...uuid, description: "Which row: needed for update, delete." },
        fields: { ...closed, properties: writable }, idempotency_key: key,
      } },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    });
    assert.deepEqual(at(_meta, "edg/operations", 2), {
      method: "DELETE", path: "/samples/{id}", entity: "sample", table: "lab.samples", action: "delete",
      tiers: { lead: { role: "edg_lab_kit_lead", writes: [], reads: [] } },
    });
    const { _meta: __, ...read } = obj(tools, 0);
    assert.deepEqual(read, {
      name: "lab_kit_bench_read",
      description: "Read bench rows of lab-kit: list (helper, visitor), get (lead, helper). The connection says who is calling, so never pass a credential.",
      inputSchema: { ...closed, required: ["action"], properties: {
        action: { type: "string", enum: ["list", "get"] }, id: { ...uuid, description: "Which row: needed for get." },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
    assert.deepEqual(at(parse(emitMcpTools(cafe)), "tools", 0, "inputSchema", "properties", "cursor"), { type: "string" });
    const addOnly = compile(edit(CAFE, (g) => {
      obj(g, "entities", "order")["rules"] = ["allow owner list,get * @cafe", "allow owner create customer_id,items_summary,total_minor @cafe"];
    }));
    assert.deepEqual(at(parse(emitMcpTools(addOnly)), "tools", 3, "annotations", "destructiveHint"), false, "it can only add");
    assert.equal(Object.hasOwn(obj(parse(emitMcpTools(addOnly)), "tools", 3, "inputSchema", "properties"), "id"), false);
  });

  it("no secret is named in either, and both hold what the handler does", () => {
    for (const c of [cafe, lab]) {
      const both = [emitOpenApi(c), emitMcpTools(c)] as const;
      for (const secret of ["card_token", "payment_ref", "pin"]) assert.doesNotMatch(both.join(""), new RegExp(`\\b${secret}\\b`));
      assert.deepEqual(contractProblems(c, ...both), []);
    }
  });

  it("the handler answers every tier as openapi.json says, and only with statuses it names", async () => {
    const doc = parse(emitOpenApi(cafe)), slice = sliceOf(cafe);
    const query = async (text: string): Promise<{ [column: string]: string }[]> => (text.includes("INTO app.edg_idempotency") ? [{ idem_key: "k" }] : []);
    const id = "c0000000-0000-4000-8000-000000000001", seen: number[] = [];
    for (const [path, ops] of Object.entries(obj(doc, "paths"))) {
      for (const [method, op] of Object.entries(obj(ops))) {
        for (const { name: tier } of cafe.graph.tiers) {
          const handler = createGraphHandler(slice, {
            db: { transaction: (work) => work({ query }) }, authenticate: () => ({ tier, tenantId: id, subjectId: id, teamId: null, assignedIds: [] }),
          });
          const call = async (headers: { readonly [name: string]: string }): Promise<{ readonly status: number; readonly body: unknown }> => {
            const r = await handler({ method: method.toUpperCase(), url: path.replace("{id}", id), headers, body: "{}" });
            assert.ok(Object.hasOwn(obj(op, "responses"), String(r.status)), `${method} ${path} as ${tier}: ${r.status} is not named`);
            seen.push(r.status);
            return { status: r.status, body: parse(r.body) };
          };
          const { status, body } = await call({ "idempotency-key": "k" }), may = Object.hasOwn(obj(op, "x-edg", "tiers"), tier);
          assert.equal(status !== 401 && status !== 403, may, `${method} ${path} as ${tier}: ${status}`);
          if (may && method !== "get") assert.equal((await call({})).status, 428);
          if (may && method === "post") {
            const missing = Object.keys(obj(body, "error", "fields")).filter((f) => f !== "customer_id"); // only an owner sends that one
            assert.deepEqual(at(doc, "components", "schemas", path === "/orders" ? "OrderCreate" : "CustomerCreate", "required"), missing);
          }
        }
      }
    }
    assert.deepEqual([...new Set(seen)].toSorted((a, b) => a - b), [200, 401, 403, 404, 422, 428]);
  });

  it("contractProblems names what a contract has too much or too little of", () => {
    const [openApi, mcp] = [emitOpenApi(cafe), emitMcpTools(cafe)];
    const changed = (text: string, change: (doc: unknown) => void): string => { const doc = parse(text); change(doc); return JSON.stringify(doc); };
    const wider = changed(openApi, (doc) => { obj(doc, "components", "schemas", "Order", "properties")["payment_ref"] = {}; });
    assert.deepEqual(contractProblems(cafe, wider, mcp), ["openapi.json has Order.payment_ref"]);
    const raised = changed(openApi, (doc) => { obj(doc, "paths", "/orders/{id}", "delete", "x-edg", "tiers", "owner")["role"] = "postgres"; });
    assert.deepEqual(contractProblems(cafe, raised, mcp), [
      "openapi.json lacks DELETE /orders/{id} delete order cafe.orders owner edg_cafe_ops_owner sends  gets ",
      "openapi.json has DELETE /orders/{id} delete order cafe.orders owner postgres sends  gets ",
    ]);
    const cut = changed(mcp, (doc) => { delete obj(doc, "tools", 3, "inputSchema", "properties", "fields", "properties")["status"]; });
    assert.deepEqual(contractProblems(cafe, openApi, cut), ["mcp-tools.json lacks cafe_ops_order_write.status"]);
    const other = compile(`${CAFE} `);
    assert.deepEqual(contractProblems(other, openApi, mcp), ["openapi.json", "mcp-tools.json"].flatMap((f) =>
      [`${f} lacks spec ${other.specSha256}`, `${f} has spec ${cafe.specSha256}`]));
  });

  it("a graph whose names meet in the contract is refused, not emitted with one schema for two", () => {
    const clash = edit(CAFE, (g) => { obj(g, "entities")["order_create"] = { ...obj(g, "entities", "customer"), path: "/creates", table: "creates" }; });
    assert.throws(() => emitAll(clash, { imports: IMPORTS }), refused("EDG_CONTRACT", /openapi\.json lacks OrderCreate\./));
  });
});

describe("chaos.test.ts: the statements", () => {
  const plan = chaosPlan(compile(LAB)), victim = "b0000000-0000-4000-8000-000000000000", id = "c0000000-0000-4000-8000-000000000000";
  /** A statement with the victim's tenant as B and the one key of every row as K. */
  const short = (sql: string): string => sql.replaceAll(`'${victim}'`, "B").replaceAll(`'${id}'`, "K");
  const probesOf = (table: number, role: string): (readonly unknown[])[] =>
    (plan.tables[table]?.probes ?? []).filter((p) => p.role === `edg_lab_kit_${role}`).map((p) => [p.act, short(p.sql), p.refused, p.open]);

  it("what a tier may do finds none of another tenant's rows; what it may not is refused to everybody", () => {
    assert.deepEqual(plan.tables.map((t) => t.table), ["lab.benches", "lab.samples"]);
    assert.deepEqual(probesOf(1, "lead").map(([act, , wrong, open]) => [act, wrong, open]), [
      ["reads the table", "0", true], ["reads its view", "0", true], ["adds a row", "42501", true], ["changes the rows", "0", true],
      ["moves the rows to its own tenant", "42501", false], ["deletes the rows", "0", true],
    ]);
    assert.deepEqual(probesOf(1, "helper"), [
      ["reads the table", "SELECT id, state, weight FROM lab.samples", "0", true], ["reads its view", "SELECT * FROM lab.samples__helper", "0", true],
      ["adds a row", "INSERT INTO lab.samples (lab_id, taken_by, state, weight, vials) VALUES (B, K, 'used', 0, 1)", "42501", true],
      ["changes the rows", "UPDATE lab.samples SET state = 'used', weight = 0", "0", true],
      ["moves the rows to its own tenant", "UPDATE lab.samples SET lab_id = 'a0000000-0000-4000-8000-000000000000'", "42501", false],
      ["deletes the rows", "DELETE FROM lab.samples", "42501", false],
    ]);
    assert.deepEqual(probesOf(1, "visitor").slice(0, 3), [
      ["reads the table", "SELECT id FROM lab.samples", "42501", false], ["adds a row", "INSERT INTO lab.samples (lab_id) VALUES (B)", "42501", false],
      ["changes the rows", "UPDATE lab.samples SET id = K", "42501", false],
    ]);
  });

  it("one row of the victim per table that every scope lets through, and a create with only its parents there", () => {
    const empty = "TRUNCATE lab.benches, lab.samples, app.audit_log, app.edg_idempotency";
    const bench = "INSERT INTO lab.benches (lab_id, bench_id, label, open, pin) VALUES (B, K, 'xx', true, 'x')";
    assert.deepEqual(short(plan.reset).split("; "), [empty, bench, [
      "INSERT INTO lab.samples (lab_id, id, bench, taken_by, crew, state, weight, vials, spare, seen_at, kept, size)",
      "VALUES (B, K, K, K, K, 'used', 0, 1, -3, '2026-01-01T00:00:00Z', false, 's')",
    ].join(" ")]);
    assert.deepEqual(plan.creates.map((c) => ({ ...c, reset: short(c.reset) })), [{
      entity: "sample", path: "/samples", reset: `${empty}; ${bench}`,
      actor: { tier: "lead", tenantId: victim, subjectId: id, teamId: id, assignedIds: [id] },
      body: JSON.stringify({
        bench: id, taken_by: id, crew: id, state: "used", weight: 0, vials: 1, spare: -3, seen_at: "2026-01-01T00:00:00Z", kept: false, size: "s",
      }),
      count: [
        "SELECT (SELECT count(*) FROM lab.samples) AS rows, (SELECT count(*) FROM app.audit_log) AS audited,",
        "(SELECT count(*) FROM app.edg_idempotency WHERE status = 201) AS answered",
      ].join(" "),
    }]);
    const helperOnly = edit(LAB, (g) => { const s = obj(g, "entities", "sample"); s["rules"] = (Array.isArray(s["rules"]) ? s["rules"] : []).slice(1); });
    const [made] = chaosPlan(compile(helperOnly)).creates;
    assert.deepEqual([made?.actor.tier, made?.body], ["helper", '{"state":"used","weight":0,"vials":1}'], "taken_by comes from the session");
    const unmade = compile(field(helperOnly, "sample", "size", "enum internal required values=s|m"));
    assert.deepEqual(chaosPlan(unmade).creates, []);
    assert.match(emitChaosTests(unmade, IMPORTS), /^\/\/ Not broken half way, because no tier can make a whole row of it: bench, sample\.$/m);
    assert.match(emitChaosTests(compile(LAB), IMPORTS), /make a whole row of it: bench\.$/m);
    assert.match(emitChaosTests(compile(CAFE), IMPORTS), /^\/\/ GENERATED by edg-compile from cafe-ops\.edg\.json .*\n.*\n.* make a whole row of it: none\.$/m);
  });

  it("a spec whose row cannot be made up is refused by name", () => {
    const scope = (dsl: string) => (g: Json): void => { obj(g, "entities", "bench", "scopes")["odd"] = dsl; };
    const cases: readonly (readonly [string, RegExp])[] = [
      [field(LAB, "sample", "taken_by", "text internal required max=35"), /sample\.taken_by: a claim it is compared with is a uuid/],
      [field(LAB, "sample", "crew", "int internal nullable"), /sample\.crew: a claim it is compared with is a uuid/],
      [field(LAB, "sample", "state", "enum internal required values=stored final=stored"), /sample\.state: every value is final/],
      [edit(LAB, scope("open = false")), /bench\.open: one scope wants true and another false, so there is no row to test with/],
    ];
    for (const [text, why] of cases) assert.throws(() => chaosPlan(compile(text)), refused("EDG_CHAOS", why));
    assert.doesNotThrow(() => chaosPlan(compile(field(LAB, "sample", "taken_by", "text internal required max=36"))));
    assert.doesNotThrow(() => chaosPlan(compile(edit(LAB, scope("open = true")))));
  });
});

describe("migration.sql: from the spec before to the next", () => {
  const LOST = ["cafe.vouchers", "cafe.customers.visits", "cafe.orders.voucher_id"];
  /** The steps between the header and the new policies: first those that take the old policies away, then what happens to the tables. */
  function steps(prev: string, next: string, allowDestructive: readonly string[] = []): { readonly before: string[]; readonly tables: string[] } {
    const { sql, drops } = planAlter(prev, next, { allowDestructive }), head = `-- GENERATED by edg-compile: cafe-ops.edg.json from spec sha256 ${
      compile(prev).specSha256} to ${compile(next).specSha256}. Do not edit.\n-- One migration for applyPgMigrations. Drops for good: ${
      allowDestructive.join(", ") || "nothing"}.\nSET LOCAL lock_timeout = '5s';\n`, tail = `\n${compile(next).sql.policySql}`;
    assert.deepEqual(drops, allowDestructive);
    assert.ok(sql.startsWith(head) && sql.endsWith(tail), sql.slice(0, 400));
    const lines = sql.slice(head.length, -tail.length).split("\n"), first = lines.findIndex((l) => !/^(REVOKE ALL ON|DROP VIEW|DROP POLICY)/.test(l));
    return first < 0 ? { before: lines, tables: [] } : { before: lines.slice(0, first), tables: lines.slice(first) };
  }

  it("forwards: what holds a thing goes before it, and what it rests on is there before it is made", () => {
    const { before, tables } = steps(BEFORE, CAFE, LOST);
    assert.equal(before.length, 3 * 4 * 6, "three tables, four tiers: one grant, one view and four policies each");
    assert.deepEqual(before.slice(-6), ["REVOKE ALL ON cafe.orders FROM edg_cafe_ops_courier;", "DROP VIEW IF EXISTS cafe.orders__courier;",
      ...["select", "insert", "update", "delete"].map((act) => `DROP POLICY IF EXISTS courier_${act} ON cafe.orders;`)]);
    assert.deepEqual(tables, [
      "REVOKE USAGE ON SCHEMA cafe FROM edg_cafe_ops_courier;",
      "ALTER TABLE cafe.orders DROP CONSTRAINT orders_voucher_id_fk;",
      "ALTER TABLE cafe.customers DROP CONSTRAINT customers_email_key;",
      "DROP TABLE cafe.vouchers;",
      "DROP INDEX cafe.orders_voucher_id_idx;",
      "ALTER TABLE cafe.customers DROP COLUMN visits;",
      "ALTER TABLE cafe.orders DROP COLUMN voucher_id;",
      "ALTER TABLE cafe.customers DROP CONSTRAINT customers_display_name_check;",
      "ALTER TABLE cafe.customers ADD CONSTRAINT customers_display_name_check CHECK (char_length(display_name) <= 60);",
      "ALTER TABLE cafe.customers ALTER COLUMN phone DROP NOT NULL;",
      "ALTER TABLE cafe.customers ALTER COLUMN loyalty_minor SET DEFAULT 0;",
      "ALTER TABLE cafe.customers ALTER COLUMN loyalty_minor SET NOT NULL;",
      "ALTER TABLE cafe.customers ADD CONSTRAINT customers_loyalty_minor_check CHECK (loyalty_minor >= 0);",
      "ALTER TABLE cafe.orders DROP CONSTRAINT orders_status_check;",
      "ALTER TABLE cafe.orders ADD CONSTRAINT orders_status_check CHECK (status IN ('placed', 'preparing', 'ready', 'collected', 'cancelled'));",
      "ALTER TABLE cafe.orders ALTER COLUMN currency SET DEFAULT 'GBP';",
      "ALTER TABLE cafe.orders ADD COLUMN pickup_note text CHECK (char_length(pickup_note) <= 120);",
    ]);
  });

  it("and the other way, where a table, a unique key and a reference are new", () => {
    assert.deepEqual(steps(CAFE, BEFORE, ["cafe.orders.pickup_note"]).tables, [
      "REVOKE USAGE ON SCHEMA cafe FROM edg_cafe_ops_anonymous;",
      "ALTER TABLE cafe.orders DROP COLUMN pickup_note;",
      "CREATE TABLE cafe.vouchers (",
      "  cafe_id uuid NOT NULL,",
      "  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,",
      "  code text NOT NULL CHECK (char_length(code) <= 12),",
      "  CONSTRAINT vouchers_tenant_key UNIQUE (cafe_id, id),",
      "  CONSTRAINT vouchers_code_key UNIQUE (cafe_id, code)",
      ");",
      "CREATE INDEX vouchers_cafe_id_idx ON cafe.vouchers (cafe_id, id);",
      "ALTER TABLE cafe.customers DROP CONSTRAINT customers_display_name_check;",
      "ALTER TABLE cafe.customers ADD CONSTRAINT customers_display_name_check CHECK (char_length(display_name) <= 40);",
      "ALTER TABLE cafe.customers ALTER COLUMN phone SET NOT NULL;",
      "ALTER TABLE cafe.customers DROP CONSTRAINT customers_loyalty_minor_check;",
      "ALTER TABLE cafe.customers ALTER COLUMN loyalty_minor DROP DEFAULT;",
      "ALTER TABLE cafe.customers ALTER COLUMN loyalty_minor DROP NOT NULL;",
      "ALTER TABLE cafe.customers ADD COLUMN visits integer NOT NULL DEFAULT 0 CHECK (visits >= 0);",
      "ALTER TABLE cafe.customers ADD CONSTRAINT customers_email_key UNIQUE (cafe_id, email);",
      "ALTER TABLE cafe.orders ADD COLUMN voucher_id uuid;",
      "ALTER TABLE cafe.orders DROP CONSTRAINT orders_status_check;",
      "ALTER TABLE cafe.orders ADD CONSTRAINT orders_status_check CHECK (status IN ('placed', 'collected'));",
      "ALTER TABLE cafe.orders ALTER COLUMN currency SET DEFAULT 'EUR';",
      "ALTER TABLE cafe.orders ADD CONSTRAINT orders_voucher_id_fk FOREIGN KEY (cafe_id, voucher_id) REFERENCES cafe.vouchers (cafe_id, id);",
      "CREATE INDEX orders_voucher_id_idx ON cafe.orders (cafe_id, voucher_id);",
    ]);
  });

  it("a wider number, a reference to another table, a rule: only what each needs", () => {
    assert.deepEqual(steps(BEFORE, field(BEFORE, "customer", "visits", "bigint internal default=0 min=0")).tables,
      ["ALTER TABLE cafe.customers ALTER COLUMN visits TYPE bigint;"]);
    const owned = edit(BEFORE, (g) => { obj(g, "entities", "order")["rules"] = ["allow owner * * @cafe"]; });
    assert.deepEqual(steps(owned, field(owned, "order", "customer_id", "uuid internal required ref=voucher")).tables, [
      "ALTER TABLE cafe.orders DROP CONSTRAINT orders_customer_id_fk;",
      "ALTER TABLE cafe.customers DROP CONSTRAINT customers_tenant_key;",
      "ALTER TABLE cafe.orders ADD CONSTRAINT orders_customer_id_fk FOREIGN KEY (cafe_id, customer_id) REFERENCES cafe.vouchers (cafe_id, id);",
    ]);
    const ruled = edit(CAFE, (g) => { obj(g, "entities", "order")["rules"] = ["allow owner * * @cafe"]; });
    assert.deepEqual(steps(CAFE, ruled).tables, []);
    const moved = edit(CAFE, (g) => { obj(g, "entities", "customer")["path"] = "/guests"; });
    assert.deepEqual([planAlter(CAFE, CAFE), planAlter(CAFE, moved)], [{ sql: "", drops: [] }, { sql: "", drops: [] }]);
  });

  it("refuses what would lose rows, or cannot be done to a table that has some", () => {
    const top = (key: string, value: string): string => edit(CAFE, (g) => { g[key] = value; });
    const rekeyed = edit(BEFORE, (g, fields) => {
      obj(g, "entities", "voucher")["primaryKey"] = "number";
      obj(g, "entities", "voucher")["fields"] = { number: fields("voucher")["id"], code: fields("voucher")["code"] };
    });
    const long = "n".repeat(48), wide = (max: number): string => field(CAFE, "customer", long, `text internal nullable max=${max}`);
    const cases: readonly (readonly [string, string, readonly string[], RegExp])[] = [
      [CAFE, top("name", "cafe-two"), [], /the name was cafe-ops and is cafe-two: that is another graph/],
      [CAFE, top("schema", "bar"), [], /the schema was cafe and is bar/],
      [CAFE, top("tenant", "shop_id"), [], /the tenant was cafe_id and is shop_id/],
      [BEFORE, rekeyed, ["cafe.vouchers.id"], /vouchers: the primary key was id and is number/],
      [CAFE, field(CAFE, "customer", "phone", "uuid pii nullable"), [], /cafe\.customers\.phone cannot turn from text into uuid: add a column/],
      [field(BEFORE, "customer", "visits", "bigint internal default=0 min=0"), BEFORE, [], /cafe\.customers\.visits cannot turn from bigint into integer/],
      [CAFE, field(CAFE, "customer", "city", "text internal required max=9"), [], /cafe\.customers\.city is new and required, and the rows there have none/],
      [BEFORE, CAFE, LOST.slice(1), /this loses cafe\.vouchers for good: name each in allowDestructive if that is meant \(a rename is a drop as well\)/],
      [BEFORE, CAFE, [], /this loses cafe\.vouchers, cafe\.customers\.visits, cafe\.orders\.voucher_id for good/],
      [BEFORE, CAFE, [...LOST, "cafe.orders"], /allowDestructive names cafe\.orders, which this change does not drop/],
      [wide(8), wide(9), [], /Postgres shortened the name customers_n+_check, so the check cannot be found by it/],
    ];
    for (const [prev, next, allowDestructive, why] of cases) assert.throws(() => planAlter(prev, next, { allowDestructive }), refused("EDG_ALTER", why));
    assert.throws(() => planAlter(BEFORE, CAFE), refused("EDG_ALTER", /this loses/));
    assert.deepEqual(steps(wide(8), edit(wide(8), (_, fields) => { fields("customer")["phone"] = "text pii nullable max=33"; })).tables.length, 2);
  });
});

describe("every file a graph compiles to", () => {
  const four = ["schema.sql", "policies.sql", "proof.json", "handler.ts"], added = ["openapi.json", "mcp-tools.json", "chaos.test.ts"];
  const prev = { spec: BEFORE, allowDestructive: ["cafe.vouchers", "cafe.customers.visits", "cafe.orders.voucher_id"] };

  it("the same bytes each time, each new file with the sha256 of its spec, and a migration only where the database changes", () => {
    const files = emitAll(CAFE, { imports: IMPORTS }), next = emitAll(CAFE, { imports: IMPORTS, prev });
    assert.deepEqual([...files], [...emitAll(CAFE, { imports: IMPORTS })]);
    assert.deepEqual([...files.keys()].toSorted(), [...four, ...added].toSorted());
    for (const name of added) assert.ok(files.get(name)?.includes(compile(CAFE).specSha256), name);
    assert.deepEqual([...next], [...files, ["migration.sql", planAlter(BEFORE, CAFE, prev).sql]]);
    assert.deepEqual([...emitAll(CAFE, { imports: IMPORTS, prev: { spec: CAFE } })], [...files]);
  });

  it("staleFiles names the file that was edited and the file that is not there", () => {
    const files = new Map(emitAll(CAFE, { imports: IMPORTS }));
    assert.deepEqual(staleFiles(CAFE, files, { imports: IMPORTS }), []);
    assert.deepEqual(staleFiles(CAFE, files, { imports: IMPORTS, prev }), ["migration.sql"]);
    files.set("openapi.json", `${files.get("openapi.json") ?? ""} `);
    files.delete("mcp-tools.json");
    assert.deepEqual(staleFiles(CAFE, files, { imports: IMPORTS }), ["openapi.json", "mcp-tools.json"]);
    const respaced = staleFiles(`${CAFE} `, emitAll(CAFE, { imports: IMPORTS }), { imports: IMPORTS });
    assert.deepEqual(respaced.toSorted(), ["proof.json", "handler.ts", ...added].toSorted(), "its sha256 is that of the file, spaces and all");
  });
});
