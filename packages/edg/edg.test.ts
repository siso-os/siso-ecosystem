// EDG v2 proofs. Static: the 2-entity graph (customers + orders) proves clean in < 5 ms; planted spec
// faults and tampered artifacts are refused with counterexamples. Dynamic: the GENERATED handler runs
// against the GENERATED schema + policies on a real throwaway Postgres 16 (unix socket only, own temp
// dir, removed in `after`). The app connects as edg_app, a NOINHERIT login that can only switch roles.
// All identities are synthetic: fixed fake uuids, .invalid emails, 0000 phone numbers.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { run } from "../blood-tools/index.ts";
import { findPoolPgBin, PgConn, PgWireError as PgError, stopWhenGone } from "../db/index.ts";
import { buildPlan, checkSpec, compile, EdgRefusal, EdgSpecError, emitPlatformSql, parseSpecText, proveStatic, verifyEmitted } from "./index.ts";
import type { Proof } from "./index.ts";
import { emitSql } from "./emit-sql.ts";
import type { Actor, Db, Handler, HandlerDeps, HttpRequest, Row, Sql } from "./http-runtime.ts";

interface EdgPgConn {
  query(text: string, params?: readonly (string | null)[]): Promise<Row[]>;
  exec(script: string): Promise<Row[]>;
  close(): Promise<void>;
}
interface Cluster { readonly socketDir: string; readonly port: number; readonly version: string; connect(user: string): Promise<EdgPgConn>; stop(): void }
function wrapConn(conn: PgConn): EdgPgConn {
  return {
    query: (text, params = []) => conn.queryObjects(text, params),
    exec: async (script) => {
      const res = await conn.query(script);
      return res.rows.map((vals) => {
        const row: Record<string, string | null> = {};
        for (let i = 0; i < vals.length; i++) row[res.columns[i] ?? `col${i}`] = vals[i] ?? null;
        return row;
      });
    },
    close: () => conn.close(),
  };
}
function pgDb(conn: EdgPgConn): Db {
  return {
    async transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
      await conn.query("BEGIN");
      try {
        const out = await work({ query: (text, params) => conn.query(text, params) });
        await conn.query("COMMIT");
        return out;
      } catch (e) { await conn.query("ROLLBACK"); throw e; }
    },
  };
}
function startCluster(superuser = "edg_super"): Cluster {
  const bin = findPoolPgBin();
  const verOut = execFileSync(join(bin, "pg_ctl"), ["--version"], { encoding: "utf8" }).trim();
  const verNum = /\(PostgreSQL\) ([\d.]+)/.exec(verOut)?.[1] ?? verOut;
  const dir = mkdtempSync(join(tmpdir(), "edgpg-"));
  const data = join(dir, "data");
  const port = randomInt(40000, 60000);
  const env = { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" };
  stopWhenGone(bin, data, dir);
  try {
    execFileSync(join(bin, "initdb"), ["-D", data, "-U", superuser, "--auth=trust", "-E", "UTF8", "--no-locale",
      "--no-sync", "--wal-segsize=1"], { stdio: "ignore", env });
    const opts = `-k ${dir} -p ${port} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_wal_size=1GB`;
    execFileSync(join(bin, "pg_ctl"), ["-D", data, "-l", join(dir, "log"), "-w", "-o", opts, "start"], { stdio: "ignore", env });
  } catch (e) {
    const log = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : "";
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`could not start Postgres (${verOut}): ${String(e)}\n${log}`, { cause: e });
  }
  let stopped = false;
  return {
    socketDir: dir, port, version: verNum,
    connect: async (user) => wrapConn(await PgConn.connect({ socketDir: dir, port, user, database: "postgres" })),
    stop: () => {
      if (stopped) return;
      stopped = true;
      try { execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], { stdio: "ignore", env }); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

const SPEC = readFileSync(new URL("./examples/cafe-ops.edg.json", import.meta.url), "utf8");
const EXISTS_RE = String.raw`EXISTS \(SELECT 1 FROM cafe\.customers parent WHERE parent\.id = orders\.customer_id\)`;

type Json = { [key: string]: unknown };
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
/** Planted spec faults: edit a fresh copy of the example graph. */
function edit(fn: (spec: Json, entity: (name: string) => Json) => void): string {
  const spec: unknown = JSON.parse(SPEC);
  assert.ok(isJson(spec));
  const ents = spec["entities"];
  assert.ok(isJson(ents));
  fn(spec, (name) => {
    const e = ents[name];
    assert.ok(isJson(e), `entity ${name}`);
    return e;
  });
  return JSON.stringify(spec);
}
const rulesEdit = (entity: string, change: (rules: string[]) => string[]) => (_: Json, e: (n: string) => Json): void => {
  e(entity)["rules"] = change(strings(e(entity)["rules"]));
};
const addRule = (entity: string, rule: string): string => edit(rulesEdit(entity, (r) => [...r, rule]));
const setField = (entity: string, field: string, dsl: string): string => edit((_, e) => {
  const f = e(entity)["fields"];
  assert.ok(isJson(f));
  f[field] = dsl;
});

function refusal(text: string, tamper: Parameters<typeof compile>[1] = {}): Proof {
  try {
    compile(text, tamper);
  } catch (e) {
    if (e instanceof EdgRefusal) return e.proof;
    throw e;
  }
  assert.fail("expected the compiler to refuse");
}
function hasViolation(p: Proof, check: string, field?: string): boolean {
  return p.violations.some((v) => v.check.startsWith(check) && (field === undefined || v.field === field));
}

describe("EDG v2 static prover: 2-entity relational graph", () => {
  it("customers + orders proves with 0 violations; the static lattice half runs in < 5 ms", () => {
    const c = compile(SPEC);
    assert.equal(c.proof.ok, true);
    assert.deepEqual(c.graph.entities.map((e) => e.entity), ["customer", "order"], "parents are ordered before children");
    assert.ok(c.proof.cells.plan > 0 && c.proof.cells.artifact > 0);
    const plan = buildPlan(parseSpecText(SPEC));
    proveStatic(plan); // warm the JIT once; then take the best of 20 runs
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const p = proveStatic(plan);
      best = Math.min(best, performance.now() - t0);
      assert.equal(p.ok, true);
    }
    assert.ok(best < 5, `static prover took ${best.toFixed(3)} ms`);
    assert.match(c.sql.schemaSql, /CONSTRAINT orders_customer_id_fk FOREIGN KEY \(cafe_id, customer_id\) REFERENCES cafe\.customers \(cafe_id, id\)/);
    assert.match(c.sql.schemaSql, /CONSTRAINT customers_tenant_key UNIQUE \(cafe_id, id\)/);
    assert.match(c.sql.policySql, new RegExp(`customer_insert ON cafe\\.orders .*WITH CHECK \\(.* AND ${EXISTS_RE}\\);`));
  });

  it("a unique field holds a value once in each tenant, and a schema that lost the key is refused", () => {
    const once = setField("order", "status", "text internal required unique max=40");
    const keys = (text: string): string[] => emitSql(buildPlan(parseSpecText(text))).schemaSql.match(/ UNIQUE \(.*\)/g) ?? [];
    assert.match(emitSql(buildPlan(parseSpecText(once))).schemaSql, /^  CONSTRAINT orders_status_key UNIQUE \(cafe_id, status\),?$/m);
    assert.deepEqual(keys(once).filter((k) => !keys(SPEC).includes(k)), [" UNIQUE (cafe_id, status)"], "no other field got one");
    const p = refusal(once, { schemaSql: (s) => s.replace("UNIQUE (cafe_id, status)", "UNIQUE (cafe_id, status, id)") });
    assert.deepEqual(p.violations.map((v) => [v.check.slice(0, 6), v.field, v.message]),
      [["EDG-P9", "status", "two rows of one tenant can hold the same status"]]);
  });

  it("a once field is written with the row and never again: nobody may update it, and nobody may delete the row", () => {
    const total = "bigint minor_money required once min=0";
    const owner = (rule: string) => rulesEdit("order", (r) => r.map((x) => x === "allow owner * * @cafe" ? rule : x));
    const spec = (rule: string): string => edit((g, e) => {
      const f = e("order")["fields"];
      assert.ok(isJson(f));
      f["total_minor"] = total;
      owner(rule)(g, e);
    });
    const plan = buildPlan(parseSpecText(spec("allow owner list,get,create,update * @cafe"))).entities.find((x) => x.spec.entity === "order");
    const may = (action: "get" | "create" | "update"): boolean | undefined =>
      plan?.tiers.find((x) => x.tier.name === "owner")?.grants[action]?.fields.includes("total_minor");
    assert.deepEqual([may("get"), may("create"), may("update")], [true, true, false], "update * leaves it out");
    const refusals: readonly (readonly [string, RegExp])[] = [
      ["allow owner * * @cafe", /order rule #\d+: total_minor is written once, so nobody may delete it; add a row that corrects it/],
      ["allow owner update status,total_minor @cafe", /total_minor is written once, so nobody may update it/],
    ];
    for (const [rule, why] of refusals) {
      assert.throws(() => compile(spec(rule)), (e: unknown) => e instanceof EdgSpecError && e.code === "EDG_ONCE" && why.test(e.message), rule);
    }
  });

  it("a row that reached a final value is closed to everybody who may change or delete it, and to nobody who reads", () => {
    const closed = (sql: string): string[] => sql.split("\n").filter((l) => l.includes(" AND status NOT IN ('collected', 'cancelled')"))
      .map((l) => /^CREATE POLICY (\w+) ON cafe\.orders .* USING \(.*NOT IN \([^()]*\)\)(?: WITH CHECK|;)/.exec(l)?.[1] ?? l);
    assert.deepEqual(closed(compile(SPEC).sql.policySql), ["owner_update", "owner_delete", "barista_update"]);
    const status = (dsl: string): string => setField("order", "status", `enum internal ${dsl}`);
    const refusals: readonly (readonly [string, RegExp])[] = [
      ["default=placed values=placed|ready final=redy", /status: final "redy" is not one of its values/],
      ["nullable values=placed|ready final=ready", /status: a field with a final value cannot be empty/],
      ["default=placed values=placed|ready final=ready|placed", /status: a new row would be finished already, its default placed is final/],
    ];
    for (const [dsl, why] of refusals) {
      assert.throws(() => parseSpecText(status(dsl)), (e: unknown) => e instanceof EdgSpecError && e.code === "EDG_FIELD" && why.test(e.message), dsl);
    }
    assert.doesNotThrow(() => parseSpecText(status("required values=placed|ready final=ready")), "a row may be made in any state it names");
  });

  const noBaristaOnCustomers = rulesEdit("customer", (r) => r.filter((x) => !x.startsWith("allow barista")));
  const cases: readonly (readonly [string, string, string, string | undefined])[] = [
    ["barista granted customer phone (pii)", addRule("customer", "allow barista get phone @cafe"), "EDG-P1", "phone"],
    ["explicit secret grant", addRule("order", "allow owner get payment_ref @cafe"), "EDG-P2", "payment_ref"],
    ["float minor_money", setField("order", "total_minor", "float minor_money required"), "EDG-P7", "total_minor"],
    ["money-named float", setField("customer", "balance", "float internal default=0"), "EDG-P7", "balance"],
    ["idempotency off", edit((root) => { root["idempotency"] = false; }), "EDG-P3", undefined],
    ["audit off", edit((root) => { root["audit"] = false; }), "EDG-P4", undefined],
    ["anonymous write", addRule("order", "allow anonymous create items_summary @cafe"), "EDG-P8", undefined],
  ];
  for (const [name, text, check, field] of cases) {
    it(`refuses: ${name}`, () => {
      const p = refusal(text);
      assert.equal(p.ok, false);
      assert.ok(hasViolation(p, check, field), `${check} ${field ?? ""} missing in ${JSON.stringify(p.violations.map((v) => v.check))}`);
    });
  }
  it("refuses a writer that cannot see the parent row, naming the exact cell (EDG-P10)", () => {
    const text = edit((root, e) => {
      noBaristaOnCustomers(root, e);
      rulesEdit("order", (r) => [...r, "allow barista create customer_id,items_summary,total_minor @cafe"])(root, e);
    });
    assert.throws(() => checkSpec(text), (e: unknown) => e instanceof EdgRefusal && e.message.includes("EDG-P10")
      && e.message.includes("order x barista x create x customer_id") && e.message.includes("cannot read customer.id"));
  });

  it("relation spec errors are typed and refused before any plan", () => {
    const bad: readonly (readonly [string, RegExp])[] = [
      [setField("order", "customer_id", "uuid internal required ref=supplier"), /EDG_RELATION: order\.customer_id: ref=supplier/],
      [setField("customer", "favourite_order", "uuid internal nullable ref=order"), /EDG_RELATION: relation cycle/],
      [setField("customer", "referrer", "uuid internal nullable ref=customer"), /self references/],
      [setField("order", "customer_id", "text internal required ref=customer"), /ref needs a non-generated uuid/],
    ];
    for (const [text, re] of bad) assert.throws(() => parseSpecText(text), (e: unknown) => e instanceof EdgSpecError && re.test(e.message));
  });
});

describe("EDG v2 second prover: edg_prove_fast reads the raw text", () => {
  const latin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");
  const swap = (from: string, to: string): string => {
    assert.equal(SPEC.split(from).length, 2, `${from} is there once`);
    return SPEC.replace(from, () => to);
  };
  const PHONE = '"phone":         "text pii nullable max=32"';

  it("runs as the pinned wasm, not as its TypeScript twin", () => {
    const { by, exit } = run("edg_prove_fast", latin1(SPEC), { builds: "" });
    assert.deepEqual([by, exit], ["wasm", 0]);
  });

  it("a key that is there twice is refused by checkSpec, compile and verifyEmitted, though JSON.parse drops the first", () => {
    const { sql, http } = compile(SPEC);
    const emitted = { schemaSql: sql.schemaSql, policySql: sql.policySql, handlerSource: http.source };
    const twice: readonly (readonly [string, string])[] = [
      [swap(PHONE, `"phone": "text pii nullable", ${PHONE}`), "entities.customer.fields.phone"],
      [swap('"tenant": "cafe_id"', '"tenant": "shop_id", "tenant": "cafe_id"'), "tenant"],
      [swap('"scopes": { "cafe": "", "self"', '"scopes": { "cafe": "id = claim:subject_id", "cafe": "", "self"'), "entities.customer.scopes.cafe"],
    ];
    for (const [text, at] of twice) {
      assert.deepEqual(parseSpecText(text), parseSpecText(SPEC), "the parsed graph shows nothing");
      assert.equal(proveStatic(buildPlan(parseSpecText(text))).ok, true, "so the TypeScript prover alone lets it through");
      const only = [["EDG-BLOOD unique-id", at]];
      const said = (p: Proof): string[][] => p.violations.map((v) => [v.check, v.entity]);
      assert.throws(() => checkSpec(text), (e: unknown) => e instanceof EdgRefusal && !e.proof.ok && e.message.includes(`unique-id ${at}`), at);
      const p = refusal(text);
      assert.deepEqual(said(p), only);
      assert.match(p.violations[0]?.message ?? "", /this name is there twice/);
      const readBack = verifyEmitted(text, emitted);
      assert.deepEqual([readBack.ok, said(readBack)], [false, only]);
    }
  });

  it("a table that no rule opens is refused, which the TypeScript prover lets through", () => {
    const text = edit(rulesEdit("order", () => []));
    assert.equal(proveStatic(buildPlan(parseSpecText(text))).ok, true);
    assert.deepEqual(refusal(text).violations.map((v) => [v.check, v.entity, v.message]),
      [["EDG-BLOOD tenancy", "order.rules", "the tenancy rule does not hold here"]]);
  });

  it("text it cannot read is neither passed nor refused by it: the TypeScript prover decides", () => {
    const FLAG = '"anonymous": "anonymous"';
    // The first is escaped ASCII. The second holds a real U+2003, which the reader trims, and which is no quote when it is cut to one byte.
    for (const flag of [String.raw`"anonymous": "\u0061nonymous"`, '"anonymous": "anonymous\u2003"']) {
      const text = swap(FLAG, flag);
      assert.equal(run("edg_prove_fast", latin1(text)).exit, 2);
      assert.equal(checkSpec(text).ok, true);
      assert.equal(compile(text).proof.ok, true);
      const leak = text.replace('"allow barista update status @cafe"', '"allow barista update status @cafe", "allow barista get pickup_note @cafe"');
      assert.equal(run("edg_prove_fast", latin1(leak)).exit, 2);
      assert.ok(hasViolation(refusal(leak), "EDG-P1", "pickup_note"));
      assert.throws(() => checkSpec(leak), EdgRefusal);
    }
    assert.throws(() => checkSpec(swap('"cafe-ops"', '"caf\u00e9"')), (e: unknown) => e instanceof EdgSpecError && e.code === "EDG_SHAPE");
  });

  it("a spec the reader refuses keeps its typed error, also when the second prover would refuse it too", () => {
    const text = swap("uuid internal required ref=customer", "uuid internal required ref=supplier");
    assert.equal(run("edg_prove_fast", latin1(text)).exit, 1);
    for (const ask of [checkSpec, compile]) assert.throws(() => ask(text), (e: unknown) => e instanceof EdgSpecError && e.code === "EDG_RELATION");
  });
});

describe("EDG v2 artifact read-back prover: tampered SQL or handler fails closed", () => {
  const tampers: readonly (readonly [string, Parameters<typeof compile>[1], string])[] = [
    ["parent-visibility EXISTS dropped from an insert policy", { policySql: (s) => s.replace(new RegExp(` AND ${EXISTS_RE}\\);`), ");") }, "EDG-P10"],
    ["table-wide GRANT SELECT", { policySql: (s) => `${s}GRANT SELECT ON cafe.customers TO edg_cafe_ops_barista;\n` }, "EDG-P1"],
    ["USING (true)", { policySql: (s) => s.replace(/(barista_select ON cafe\.orders FOR SELECT TO \w+ USING \().*?\);$/m, "$1true);") }, "EDG-P5"],
    ["a finished order open to an update again",
      { policySql: (s) => s.replace(/(barista_update .*?) AND status NOT IN \('collected', 'cancelled'\)/, "$1") }, "EDG-P9"],
    ["a finished order open to a delete again",
      { policySql: (s) => s.replace(/(owner_delete .*?) AND status NOT IN \('collected', 'cancelled'\)/, "$1") }, "EDG-P9"],
    ["RLS not forced", { policySql: (s) => s.replace("ALTER TABLE cafe.orders FORCE ROW LEVEL SECURITY;\n", "") }, "EDG-P5"],
    ["definer view", { policySql: (s) => s.replace("(security_invoker = true, security_barrier = true)", "(security_barrier = true)") }, "EDG-P5"],
    ["ALTER ROLE ... BYPASSRLS", { policySql: (s) => `${s}ALTER ROLE edg_cafe_ops_barista BYPASSRLS;\n` }, "EDG-P5"],
    ["role escalation by membership", { policySql: (s) => `${s}GRANT edg_cafe_ops_owner TO edg_cafe_ops_barista;\n` }, "EDG-P5"],
    ["FK without the tenant column",
      { schemaSql: (s) => s.replace("(cafe_id, customer_id) REFERENCES cafe.customers (cafe_id, id)", "(customer_id) REFERENCES cafe.customers (id)") },
      "EDG-P10"],
    ["money column turned float", { schemaSql: (s) => s.replace("total_minor bigint NOT NULL", "total_minor double precision NOT NULL") }, "EDG-P7"],
    ["schema smuggles a grant", { schemaSql: (s) => `${s}GRANT ALL ON cafe.orders TO PUBLIC;\n` }, "EDG-P5"],
    ["handler projection widened to pii", { handlerSource: (s) => s.replace(/("read": \[\s*"id",\s*"display_name")(\s*\])/, '$1, "phone"$2') }, "EDG-P1"],
    ["handler idempotency guard removed", { handlerSource: (s) => s.replace("// EDG-GUARD:idempotency", "// guard removed") }, "EDG-P3"],
    ["handler slice smuggles a secret rule",
      { handlerSource: (s) => s.replace(/"fields": \{(\s*)"id": \{/, '"fields": {$1"card_token": { "type": "text", "required": false },$1"id": {') }, "EDG-P2"],
    ["handler slice removed", { handlerSource: (s) => s.replace("/*EDG-SLICE*/", "") }, "EDG-P9"],
  ];
  for (const [name, tamper, check] of tampers) {
    it(`refuses: ${name}`, () => {
      const p = refusal(SPEC, tamper);
      assert.ok(hasViolation(p, check), `${check} missing in ${JSON.stringify(p.violations.map((v) => `${v.check}: ${v.message}`))}`);
    });
  }

  it("verifyEmitted re-proves files read back from disk and refuses a planted on-disk edit", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "edg-readback-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const c = compile(SPEC);
    for (const [k, v] of c.files) writeFileSync(join(dir, k), v);
    const read = (f: string): string => readFileSync(join(dir, f), "utf8");
    const clean = verifyEmitted(SPEC, { schemaSql: read("schema.sql"), policySql: read("policies.sql"), handlerSource: read("handler.ts") });
    assert.equal(clean.ok, true, JSON.stringify(clean.violations));
    const widened = read("policies.sql").replace("GRANT SELECT (id, display_name) ON", "GRANT SELECT (id, display_name, phone) ON");
    writeFileSync(join(dir, "policies.sql"), widened);
    const tampered = verifyEmitted(SPEC, { schemaSql: read("schema.sql"), policySql: read("policies.sql"), handlerSource: read("handler.ts") });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.violations.some((v) => v.check.startsWith("EDG-P1") && v.field === "phone" && v.tier === "barista"));
  });
});

// Postgres 16 discovery lives in packages/db (single PG wire & binary resolver across Bedrock).

// ---- dynamic proof on a real Postgres 16 ----
const W1 = "11111111-1111-4111-8111-111111111111";
const W2 = "22222222-2222-4222-8222-222222222222";
const CUST1 = "c0000000-0000-4000-8000-000000000001"; // subject of the "customer" token
const CUST2 = "c0000000-0000-4000-8000-000000000002";
const CUST_W2 = "c0000000-0000-4000-8000-000000000009"; // lives in the other tenant
const NOBODY = "c0000000-0000-4000-8000-0000000000ff";
const ORD1 = "a0000000-0000-4000-8000-000000000001";

const actor = (tier: string, tenantId: string, subjectId: string | null): Actor => ({ tier, tenantId, subjectId, teamId: null, assignedIds: [] });
const TOKENS = new Map<string, Actor>([
  ["owner", actor("owner", W1, "e0000000-0000-4000-8000-000000000001")],
  ["owner2", actor("owner", W2, "e0000000-0000-4000-8000-000000000002")],
  ["barista", actor("barista", W1, "e0000000-0000-4000-8000-000000000003")],
  ["customer", actor("customer", W1, CUST1)],
  ["stranger", actor("customer", W1, NOBODY)],
]);
function authenticate(headers: HttpRequest["headers"]): Actor | null {
  const auth = headers["authorization"];
  if (auth === undefined) return actor("anonymous", W1, null);
  return TOKENS.get(auth.replace(/^Bearer /, "")) ?? null;
}
function req(method: string, url: string, opts: { token?: string; key?: string; body?: unknown } = {}): HttpRequest {
  const headers: { [k: string]: string } = {};
  if (opts.token !== undefined) headers["authorization"] = `Bearer ${opts.token}`;
  if (opts.key !== undefined) headers["idempotency-key"] = opts.key;
  return { method, url, headers, body: opts.body === undefined ? "" : JSON.stringify(opts.body) };
}
interface Res { readonly status: number; readonly headers: { readonly [k: string]: string }; readonly body: string; readonly json: Json }
function isHandlerModule(m: unknown): m is { createHandler: (deps: HandlerDeps) => Handler } {
  return typeof m === "object" && m !== null && "createHandler" in m && typeof m.createHandler === "function";
}
const items = (r: Res): Json[] => {
  const d = r.json["data"];
  assert.ok(Array.isArray(d), `expected a list: ${r.body}`);
  return d.filter((x): x is Json => typeof x === "object" && x !== null);
};
const item = (r: Res): Json => {
  const d = r.json["data"];
  assert.ok(typeof d === "object" && d !== null && !Array.isArray(d), `expected an item: ${r.body}`);
  return { ...d };
};
const errCode = (r: Res): unknown => {
  const e = r.json["error"];
  return typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
};

describe("EDG v2 on a real Postgres 16: customers + orders", () => {
  let cluster: Cluster | undefined;
  let genDir = "";
  let su: EdgPgConn;
  let app: EdgPgConn;
  let app2: EdgPgConn;
  let direct: EdgPgConn;
  let h: Handler;
  let h2: Handler;
  let seq = 0;
  const call = async (handler: Handler, r: HttpRequest): Promise<Res> => {
    const res = await handler(r);
    const parsed: unknown = JSON.parse(res.body);
    assert.ok(typeof parsed === "object" && parsed !== null);
    return { ...res, json: { ...parsed } };
  };
  /** Run one statement as a tier role directly against the database, bypassing every handler. */
  const asRole = async (role: string, text: string, params: readonly (string | null)[] = []): Promise<string> => {
    await direct.query("BEGIN");
    try {
      await direct.query(`SET LOCAL ROLE ${role}`);
      await direct.query("SELECT set_config('edg.tenant_id', $1, true), set_config('edg.subject_id', $2, true)", [W1, CUST1]);
      await direct.query(text, params);
      return "ok";
    } catch (e) {
      return e instanceof PgError ? e.code : String(e);
    } finally {
      await direct.query("ROLLBACK");
    }
  };
  const suCode = async (text: string, params: readonly (string | null)[]): Promise<string> => {
    try { await su.query(text, params); return "ok"; } catch (e) { return e instanceof PgError ? e.code : String(e); }
  };

  before(async () => {
    cluster = startCluster();
    genDir = mkdtempSync(join(tmpdir(), "edg-gen-"));
    const c = compile(SPEC);
    for (const [k, v] of c.files) writeFileSync(join(genDir, k), v);
    su = await cluster.connect("edg_super");
    const [v] = await su.query("SELECT current_setting('server_version_num') AS v");
    assert.match(v?.["v"] ?? "", /^16\d{4}$/, "these proofs target Postgres 16");
    await su.exec(emitPlatformSql());
    await su.exec(readFileSync(join(genDir, "schema.sql"), "utf8"));
    await su.exec(readFileSync(join(genDir, "policies.sql"), "utf8"));
    await su.exec("ALTER ROLE edg_app LOGIN");
    const cust = "INSERT INTO cafe.customers (cafe_id, id, display_name, phone, email, card_token) VALUES ($1, $2, $3, $4, $5, $6)";
    await su.query(cust, [W1, CUST1, "Drill Customer One", "+1-555-0101", "one@example.invalid", "tok_synthetic_1"]);
    await su.query(cust, [W1, CUST2, "Drill Customer Two", "+1-555-0102", "two@example.invalid", null]);
    await su.query(cust, [W2, CUST_W2, "Other Tenant Customer", "+1-555-0109", "nine@example.invalid", null]);
    const ord = ["INSERT INTO cafe.orders (cafe_id, id, customer_id, items_summary, total_minor, pickup_note, payment_ref)",
      "VALUES ($1, $2, $3, $4, $5, $6, $7)"];
    await su.query(ord.join(" "),
      [W1, ORD1, CUST1, "2x flat white", "780", "leave at the window", "pay_synthetic_1"]);
    app = await cluster.connect("edg_app");
    app2 = await cluster.connect("edg_app");
    direct = await cluster.connect("edg_app");
    const mod: unknown = await import(pathToFileURL(join(genDir, "handler.ts")).href);
    assert.ok(isHandlerModule(mod), "generated handler exports createHandler");
    const requestId = (): string => `req-${++seq}`;
    h = mod.createHandler({ db: pgDb(app), authenticate, requestId });
    h2 = mod.createHandler({ db: pgDb(app2), authenticate, requestId });
  });

  after(async () => {
    await Promise.allSettled([app?.close(), app2?.close(), direct?.close(), su?.close()]);
    cluster?.stop();
    if (genDir !== "") rmSync(genDir, { recursive: true, force: true });
  });

  it("runs on Postgres 16.x", () => {
    assert.match(cluster?.version ?? "", /^16\./);
  });

  it("FK enforcement: a dangling customer_id is refused by the database itself (23503)", async () => {
    assert.equal(await suCode("INSERT INTO cafe.orders (cafe_id, customer_id, items_summary, total_minor) VALUES ($1, $2, 'x', 100)", [W1, NOBODY]), "23503");
    const del = await call(h, req("DELETE", `/customers/${CUST1}`, { token: "owner", key: "del-referenced" }));
    assert.equal(del.status, 422, del.body);
    assert.equal(errCode(del), "reference_invalid");
    const danglingBody = { customer_id: NOBODY, items_summary: "x", total_minor: 100 };
    const dangling = await call(h, req("POST", "/orders", { token: "owner", key: "dangling", body: danglingBody }));
    assert.equal(dangling.status, 403, dangling.body);
  });

  it("cross-tenant FK refusal: RLS parent check (403) and the composite FK even when RLS is bypassed (23503)", async () => {
    const body = { customer_id: CUST_W2, items_summary: "smuggled", total_minor: 100 };
    const viaApi = await call(h, req("POST", "/orders", { token: "owner", key: "xt-1", body }));
    assert.equal(viaApi.status, 403, viaApi.body);
    const move = await call(h, req("PATCH", `/orders/${ORD1}`, { token: "owner", key: "xt-2", body: { customer_id: CUST_W2 } }));
    assert.equal(move.status, 403, move.body);
    assert.equal(await suCode("INSERT INTO cafe.orders (cafe_id, customer_id, items_summary, total_minor) VALUES ($1, $2, 'x', 100)", [W1, CUST_W2]), "23503");
    assert.equal(await asRole("edg_cafe_ops_owner", "INSERT INTO cafe.orders (cafe_id, customer_id, items_summary, total_minor) VALUES ($1, $2, 'x', 100)",
      [W1, CUST_W2]), "42501");
    const other = await call(h, req("GET", "/orders", { token: "owner2" }));
    assert.deepEqual(items(other), [], "tenant 2 sees none of tenant 1's orders");
  });

  it("a customer creates its own order: customer_id is filled from the session and must be a visible parent", async () => {
    const ok = await call(h, req("POST", "/orders", { token: "customer", key: "mine-1", body: { items_summary: "1x cortado", total_minor: 350 } }));
    assert.equal(ok.status, 201, ok.body);
    assert.equal(item(ok)["customer_id"], CUST1);
    const spoof = await call(h, req("POST", "/orders", { token: "customer", key: "mine-2", body: { customer_id: CUST2, items_summary: "x", total_minor: 1 } }));
    assert.equal(spoof.status, 403);
    assert.equal(errCode(spoof), "field_forbidden");
    const orphan = await call(h, req("POST", "/orders", { token: "stranger", key: "mine-3", body: { items_summary: "x", total_minor: 1 } }));
    assert.equal(orphan.status, 403, "a session whose customer row does not exist cannot create an order");
  });

  it("a finished order: the owner can neither change nor delete it, and is told so; an open one still moves", async () => {
    const tea = { customer_id: CUST2, items_summary: "1x tea", total_minor: 300 };
    const made = await call(h, req("POST", "/orders", { token: "owner", key: "fin-1", body: tea }));
    const at = `/orders/${String(item(made)["id"])}`;
    const send = async (method: string, token: string, key: string, body?: { [field: string]: unknown }): Promise<Res> =>
      call(h, req(method, at, { token, key, ...(body === undefined ? {} : { body }) }));
    assert.equal(item(await send("PATCH", "owner", "fin-2", { total_minor: 310 }))["total_minor"], 310, "open");
    assert.equal(item(await send("PATCH", "barista", "fin-3", { status: "collected" }))["status"], "collected", "it may reach the final value");
    for (const [key, body] of [["fin-4", { total_minor: 1 }], ["fin-5", { status: "placed" }]] as const) {
      const no = await send("PATCH", "owner", key, body);
      assert.deepEqual([no.status, errCode(no)], [409, "not_changeable"], key);
    }
    const gone = await send("DELETE", "owner", "fin-6");
    assert.deepEqual([gone.status, errCode(gone)], [409, "not_changeable"]);
    const [row] = await su.query("SELECT status, total_minor::text AS total FROM cafe.orders WHERE id = $1", [String(item(made)["id"])]);
    assert.deepEqual([row?.["status"], row?.["total"]], ["collected", "310"]);
    const nobody = await call(h, req("PATCH", `/orders/${CUST1}`, { token: "owner", key: "fin-7", body: { status: "ready" } }));
    assert.deepEqual([nobody.status, errCode(nobody)], [404, "not_found"], "an order that is not there stays not found");
  });

  it("PII masking: barista never receives pii keys, and the database refuses the columns directly (42501)", async () => {
    const list = items(await call(h, req("GET", "/customers", { token: "barista" })));
    assert.ok(list.length >= 2);
    for (const row of list) assert.deepEqual(Object.keys(row).toSorted(), ["display_name", "id"]);
    const orders = items(await call(h, req("GET", "/orders", { token: "barista" })));
    for (const row of orders) assert.equal(Object.hasOwn(row, "pickup_note"), false);
    assert.equal(await asRole("edg_cafe_ops_barista", "SELECT phone FROM cafe.customers"), "42501");
    assert.equal(await asRole("edg_cafe_ops_barista", "SELECT email FROM cafe.customers"), "42501");
    assert.equal(await asRole("edg_cafe_ops_barista", "SELECT pickup_note FROM cafe.orders"), "42501");
    assert.equal(await asRole("edg_cafe_ops_barista", "SELECT * FROM cafe.customers"), "42501");
    assert.equal(await asRole("edg_cafe_ops_owner", "SELECT card_token FROM cafe.customers"), "42501", "secret is refused even to the privileged tier");
    assert.equal(await asRole("edg_cafe_ops_owner", "SELECT payment_ref FROM cafe.orders"), "42501");
    assert.equal(await asRole("edg_cafe_ops_barista", "SELECT id, display_name FROM cafe.customers"), "ok");
    const own = items(await call(h, req("GET", "/customers", { token: "customer" })));
    assert.deepEqual(own.map((r) => r["id"]), [CUST1], "the data subject sees only its own row");
    assert.equal(own[0]?.["phone"], "+1-555-0101");
    const owner = items(await call(h, req("GET", "/customers", { token: "owner" })));
    assert.ok(owner.every((r) => Object.hasOwn(r, "phone") && !Object.hasOwn(r, "card_token")));
  });

  it("Idempotency-Key: 428 without it, byte-identical replay, 409 on reuse, one row under a race", async () => {
    const body = { customer_id: CUST2, items_summary: "3x espresso", total_minor: 600 };
    assert.equal((await call(h, req("POST", "/orders", { token: "owner", body }))).status, 428);
    const first = await call(h, req("POST", "/orders", { token: "owner", key: "idem-1", body }));
    assert.equal(first.status, 201, first.body);
    const replay = await call(h, req("POST", "/orders", { token: "owner", key: "idem-1", body }));
    assert.equal(replay.status, 201);
    assert.equal(replay.body, first.body);
    assert.equal(replay.headers["idempotent-replayed"], "true");
    const reuse = await call(h, req("POST", "/orders", { token: "owner", key: "idem-1", body: { ...body, total_minor: 601 } }));
    assert.equal(reuse.status, 409);
    assert.equal(errCode(reuse), "idempotency_key_reused");
    const race = { ...body, items_summary: "race" };
    const [a, b] = await Promise.all([
      call(h, req("POST", "/orders", { token: "owner", key: "race", body: race })),
      call(h2, req("POST", "/orders", { token: "owner", key: "race", body: race })),
    ]);
    const statuses = [a.status, b.status].toSorted((x, y) => x - y);
    const replayed = statuses[0] === 201 && statuses[1] === 201 && a.body === b.body;
    const inFlight = statuses[0] === 201 && statuses[1] === 409;
    assert.ok(replayed || inFlight, `race outcome ${statuses.join(",")}`);
    const [n] = await su.query("SELECT count(*)::text AS n FROM cafe.orders WHERE items_summary = 'race'");
    assert.equal(n?.["n"], "1");
  });

  it("float money is refused at the boundary (422) and stored money stays integer minor units", async () => {
    const r = await call(h, req("POST", "/orders", { token: "owner", key: "float-1", body: { customer_id: CUST2, items_summary: "x", total_minor: 12.5 } }));
    assert.equal(r.status, 422);
    const err = r.json["error"];
    assert.ok(typeof err === "object" && err !== null && "fields" in err && typeof err.fields === "object" && err.fields !== null);
    assert.match(String(Object.getOwnPropertyDescriptor(err.fields, "total_minor")?.value), /whole number/);
    const insert = "INSERT INTO cafe.orders (cafe_id, customer_id, items_summary, total_minor) VALUES ($1, $2, 'x', $3)";
    assert.equal(await suCode(insert, [W1, CUST1, "12.5"]), "22P02");
  });

  it("audit rows carry field names, never values", async () => {
    const rows = await su.query("SELECT entity, action, fields::text AS f FROM app.audit_log WHERE entity = 'order' AND action = 'create' ORDER BY id");
    assert.ok(rows.length >= 1);
    const all = rows.map((r) => r["f"] ?? "").join(" ");
    assert.match(all, /items_summary/);
    assert.doesNotMatch(all, /cortado|espresso|\d{3}/);
  });
});
