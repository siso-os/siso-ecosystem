// The MCP agent surface, wired to the REAL organ registry and the REAL compiler:
// catalog drift fails closed, every answer fits 180 tokens, and query -> validate -> compile round-trips.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isRecord, parseJson } from "../packages/contract/index.ts";
import { compileScreenToHtml, compileScreenToReact, parseEdg } from "../packages/compiler/index.ts";
import { preset } from "../packages/dna/index.ts";
import { ORGANS, ORGAN_IDS } from "../packages/organs/index.ts";
import { parseGapLog } from "../packages/shared/index.ts";
import { RPC, TOKEN_BUDGET, TOOLS, approxTokens, buildCatalog, fitBudget, handleMessage, queryBank, specTemplate,
  validateSpec } from "../packages/mcp/index.ts";
import type { CatalogOrgan, Deps, StarterSpec } from "../packages/mcp/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/siso-ui-bank-mcp.ts", import.meta.url));
const run = promisify(execFile);
const CATALOG: readonly CatalogOrgan[] = buildCatalog();

function memoryDeps(): Deps & { log: string[] } {
  const log: string[] = [];
  return { catalog: CATALOG, log, readGapLog: async () => log.join(""), appendGapLine: async (line) => { log.push(line); }, now: () =>
    "2026-12-10T00:00:00Z" };
}

const field = (value: unknown, ...path: Array<string | number>): unknown => {
  let cur = value;
  for (const key of path) cur = typeof key === "number" ? (Array.isArray(cur) ? cur[key] : undefined) : isRecord(cur) ? cur[key] : undefined;
  return cur;
};
const toolText = (response: unknown): unknown => JSON.parse(String(field(response, "result", "content", 0, "text")));

// ---------------------------------------------------------------- catalog = the real registry

test("catalog: exactly the registry's six organs, in order, each with a purpose and an intent vocabulary", () => {
  assert.deepEqual(CATALOG.map((o) => o.id), [...ORGAN_IDS]);
  for (const o of CATALOG) {
    assert.equal(o.def, ORGANS[o.id]);
    assert.ok(o.purpose.length > 0, o.id);
    assert.ok(Object.keys(o.keywords).length >= 5, `${o.id} has an intent vocabulary`);
  }
});

// ---------------------------------------------------------------- query + token budget

const INTENTS: Array<[string, string]> = [
  ["sortable invoices table with pagination", "record-table"],
  ["weekly payout ledger with reconciliation", "ledger-money-view"],
  ["customer detail drawer", "entity-detail-drawer"],
  ["refund approval queue", "approval-queue"],
  ["revenue KPI scorecard on the dashboard", "kpi-telemetry-strip"],
  ["3 step onboarding wizard for new tenants", "form-wizard"],
];

test("query: every real organ is reachable from a plain-language intent", () => {
  for (const [intent, organ] of INTENTS) assert.equal(queryBank(CATALOG, { intent }).result.organ, organ, intent);
  assert.deepEqual(new Set(INTENTS.map(([, o]) => o)), new Set(ORGAN_IDS));
});

test("query: deterministic, and unmatched intents return conf none pointing at ui_bank_log_gap", () => {
  const input = { intent: "invoice table", entityFields: ["id", "amount"], maxResults: 3 };
  assert.equal(queryBank(CATALOG, input).text, queryBank(CATALOG, input).text);
  const none = queryBank(CATALOG, { intent: "signature pad capture" }).result;
  assert.deepEqual([none.organ, none.conf, none.next], [null, "none", "ui_bank_log_gap"]);
});

test("query: guesses the entity and uses the caller's fields in a real compiler ScreenSpec", () => {
  const out = queryBank(CATALOG, { intent: "invoices table", entityFields: ["id", "customer", "amount", "status", "bad name!", "customer"] });
  assert.deepEqual(out.result.spec, { id: "invoice-record", title: "Invoice", organ: "record-table", entity: "invoice", capability: "invoice:list",
    columns: ["customer", "amount", "status"] });
});

test("token budget: every answer is <= 180 approx tokens, including hostile inputs", () => {
  const longFields = Array.from({ length: 32 }, (_, i) => `extraordinarilyLongFieldName${i}xx`);
  const hostile = [
    ...INTENTS.map(([intent]) => ({ intent, entityFields: longFields, maxResults: 3 })),
    { intent: "table grid list wizard drawer ledger approval kpi ".repeat(40), entityFields: longFields, maxResults: 3 },
    { intent: "Ünïcödé 表格 table \u{1f4b8} with emoji \u{1f680}\u{1f680}", entityFields: longFields, maxResults: 3 },
    { intent: "zzz", maxResults: 99 },
  ];
  for (const input of hostile) {
    const out = queryBank(CATALOG, input);
    assert.ok(out.tokens <= TOKEN_BUDGET, `${out.tokens} tokens for ${input.intent.slice(0, 40)}`);
    assert.equal(out.tokens, approxTokens(out.text));
    assert.deepEqual(JSON.parse(out.text), out.result);
  }
});

test("token budget: fitBudget degrades rung by rung and never exceeds the ceiling", () => {
  const out = fitBudget({ organ: "record-table", conf: "high", why: "x".repeat(900), alt: ["a".repeat(300)] }, 40);
  assert.ok(out.tokens <= 40);
  assert.deepEqual(out.result, { organ: "record-table", conf: "high" });
  assert.throws(() => fitBudget({ organ: "x".repeat(500), conf: "high" }, 10), /TOKEN_BUDGET_UNREACHABLE/);
  assert.equal(approxTokens("abc"), 1);
  assert.equal(approxTokens("abcd"), 2);
  assert.equal(approxTokens("\u{1f4b8}"), 2, "4 UTF-8 bytes");
});

// ---------------------------------------------------------------- query -> validate -> compile (real compiler)

/** An EDG whose entity has every field a starter spec may bind, with the kinds the registry demands. */
function edgFor(spec: StarterSpec): unknown {
  const fields: Record<string, string> = { id: "uuid public generated", currency: "text internal default=USD" };
  const names = new Set<string>([...(spec.columns ?? []), ...(spec.sections ?? []).flatMap((s) => s.fields), ...Object.values(spec.bind ?? {}),
    ...(spec.metrics ?? []).map((m) => m.field)]);
  for (const n of names) fields[n] = /amount|total/i.test(n) ? "bigint minor_money nullable" : "text internal nullable";
  const bind = spec.bind ?? {};
  if (bind["amount"] !== undefined) fields[bind["amount"]] = "bigint minor_money nullable";
  if (bind["status"] !== undefined) fields[bind["status"]] = "enum internal nullable values=open|paid";
  if (bind["date"] !== undefined) fields[bind["date"]] = "timestamptz internal nullable";
  if (bind["reversibility"] !== undefined) fields[bind["reversibility"]] = "enum internal required values=reversible|money|one_way_door";
  for (const m of spec.metrics ?? []) fields[m.field] = "int internal nullable";
  return {
    edg: 2, name: "acme", schema: "acme", tenant: "acme_id", idempotency: true, audit: true, cursorPagination: true, tiers: { owner: "privileged" },
    entities: { [spec.entity]: { path: "/things", table: "things", primaryKey: "id", fields, scopes: { org: "" }, rules: ["allow owner * * @org"] } },
  };
}

test("round trip: every organ's starter spec passes the REAL validator and compiles to HTML + sealed React", () => {
  for (const organ of CATALOG) {
    for (const fields of [undefined, ["id", "title", "amount", "status", "created_on", "count", "notes"]]) {
      const spec = specTemplate(CATALOG, organ.id, "invoice", fields);
      assert.ok(spec !== null, organ.id);
      const edg = edgFor(spec);
      assert.deepEqual(validateSpec(spec, edg), { ok: true, organ: organ.id, entity: "invoice", capability: "invoice:list",
        columns: spec.columns?.length ?? 0, actions: spec.actions?.length ?? 0 }, organ.id);
      const parsed = parseEdg(edg);
      assert.match(compileScreenToHtml(spec, parsed, preset("signal-commerce")), new RegExp(`data-organ-root="${organ.id}"`));
      assert.match(compileScreenToReact(spec, parsed, preset("signal-commerce")), new RegExp(`^// siso-ui-bank:sealed organ=${organ.id} `));
      assert.ok(approxTokens(JSON.stringify({ organ: organ.id, conf: "high", spec })) <= TOKEN_BUDGET, `${organ.id} starter fits the budget`);
    }
  }
});

test("validate: the real compiler's issue codes and paths come back; bad EDGs are reported, not thrown", () => {
  const edg = parseJson(readFileSync(join(ROOT, "examples", "agency-ops", "edg.json"), "utf8"));
  const ledger = parseJson(readFileSync(join(ROOT, "examples", "agency-ops", "screens", "ledger.spec.json"), "utf8"));
  assert.equal(validateSpec(ledger, edg).ok, true);
  const bad = validateSpec({ id: "x", title: "X", organ: "ledger-money-view", entity: "ledger_line", capability: "admin", columns: ["nope"], bind: {
    amount: "memo", status: "status", date: "date" }, colour: "red" }, edg);
  assert.equal(bad.ok, false);
  const codes = bad.ok ? [] : bad.errors.map((e) => `${e.code}:${e.path}`);
  for (const want of ["unknown-key:screen.colour", "role-name-capability:screen.capability", "unknown-field:screen.columns[0]",
    "float-money:screen.bind.amount"]) assert.ok(codes.includes(want), `${want} in ${codes.join(", ")}`);
  const brokenEdg = validateSpec(ledger, { $schema: "siso.edg/1", tenant: "acme", capabilities: [], entities: { thing: { fields: { id: {
    kind: "float" } } } } });
  assert.equal(brokenEdg.ok ? "" : brokenEdg.stage, "edg");
});

// ---------------------------------------------------------------- protocol (in-process)

test("protocol: initialize negotiates a version; tools/list exposes exactly the four bank tools", async () => {
  const deps = memoryDeps();
  assert.equal(field(await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }, deps), "result",
    "protocolVersion"), "2024-11-05");
  assert.equal(field(await handleMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, deps), "result",
    "protocolVersion"), "2025-06-18");
  const tools = field(await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps), "result", "tools");
  assert.ok(Array.isArray(tools));
  assert.deepEqual(tools.map((t: unknown) => field(t, "name")), ["ui_bank_query", "ui_bank_validate_spec", "ui_bank_log_gap", "ui_bank_stats"]);
  for (const tool of TOOLS) assert.equal(tool.inputSchema.type, "object");
  assert.ok(approxTokens(JSON.stringify(tools)) < 600, "the whole tool surface stays small in an agent's context");
});

test("protocol: errors - notification, unknown method, unknown tool, bad params, batch, non-RPC", async () => {
  const deps = memoryDeps();
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, deps), null);
  assert.equal(field(await handleMessage({ jsonrpc: "2.0", id: 3, method: "nope" }, deps), "error", "code"), RPC.methodNotFound);
  assert.equal(field(await handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "rm_rf" } }, deps), "error", "code"),
    RPC.invalidParams);
  assert.equal(field(await handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ui_bank_query", arguments: [] } }, deps), "error",
    "code"), RPC.invalidParams);
  assert.equal(field(await handleMessage([{ jsonrpc: "2.0", id: 6, method: "ping" }], deps), "error", "code"), RPC.invalidRequest);
  assert.equal(field(await handleMessage({ id: 7, method: "ping" }, deps), "error", "code"), RPC.invalidRequest);
  assert.deepEqual(await handleMessage({ jsonrpc: "2.0", id: 8, method: "ping" }, deps), { jsonrpc: "2.0", id: 8, result: {} });
  assert.equal(field(await handleMessage({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ui_bank_query", arguments: { intent: 5 } } },
    deps), "result", "isError"), true);
});

test("protocol: log_gap seals receipts, refuses secrets; stats counts gaps per blocking organ", async () => {
  const deps = memoryDeps();
  const call = (name: string, args: Record<string, unknown>): Promise<unknown> => handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name, arguments: args } }, deps);
  assert.equal(field(await call("ui_bank_log_gap", { repoId: "house-a", screenIntent: "rota",
    reason: `token sk-${"x".repeat(24)}`, customLocWritten: 1 }), "result", "isError"), true);
  assert.equal(deps.log.length, 0, "nothing written for a refused gap");
  assert.deepEqual(field(toolText(await call("ui_bank_log_gap", { repoId: "house-a" })), "errors", 0, "path"), "$.screenIntent");
  for (const repoId of ["house-a", "house-b"]) {
    const res = await call("ui_bank_log_gap", { repoId, screenIntent: "staff rota calendar", reason: "no calendar organ", customLocWritten: 240,
      tokensSpentEst: 9000 });
    assert.equal(field(toolText(res), "archetype"), "novel");
  }
  await call("ui_bank_log_gap", { repoId: "house-a", screenIntent: "payout ledger export", blockedOrgan: "ledger-money-view", reason: "needs PDF export",
    customLocWritten: 40 });
  assert.equal(parseGapLog(deps.log.join("")).receipts.length, 3);
  assert.deepEqual(toolText(await call("ui_bank_stats", {})), {
    organs: 6, coverage: { gaps: 3, onExistingOrgans: 1, novel: 2 }, invalidLines: 0,
    byArchetype: { novel: 2, "ledger-money-view": 1 },
  });
});

// ---------------------------------------------------------------- real stdio server + CLI (bin/siso-ui-bank-mcp.ts)

let root = "";
before(async () => { root = await mkdtemp(join(tmpdir(), "ui-bank-mcp-")); });
after(async () => { await rm(root, { recursive: true, force: true }); });

test("stdio: a spawned server speaks newline-delimited JSON-RPC end to end", { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, [BIN], { cwd: root, env: { ...process.env, SISO_UI_BANK_ROOT: root }, stdio: ["pipe", "pipe", "pipe"] });
  const waiters = new Map<unknown, (value: unknown) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg: unknown = JSON.parse(line);
    waiters.get(field(msg, "id"))?.(msg);
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const send = (raw: string, id: unknown): Promise<unknown> => new Promise((done) => { waiters.set(id, done); child.stdin.write(`${raw}\n`); });
  const rpc = (id: number, method: string, params?: Record<string, unknown>): Promise<unknown> => send(JSON.stringify({ jsonrpc: "2.0", id, method,
    ...(params === undefined ? {} : { params }) }), id);
  try {
    assert.equal(field(await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } }),
      "result", "serverInfo", "name"), "siso-ui-bank");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    assert.equal(field(await rpc(2, "tools/list"), "result", "tools", 0, "name"), "ui_bank_query");
    assert.equal(field(await send("{not json", null), "error", "code"), RPC.parse);
    const text = String(field(await rpc(3, "tools/call", { name: "ui_bank_query", arguments: { intent: "orders ledger", entityFields: ["id", "total",
      "status", "posted_on"] } }), "result", "content", 0, "text"));
    assert.ok(approxTokens(text) <= TOKEN_BUDGET);
    assert.deepEqual(field(JSON.parse(text), "spec", "bind"), { amount: "total", status: "status", date: "posted_on" });
    assert.equal(field(await rpc(4, "tools/call", { name: "ui_bank_log_gap", arguments: { repoId: "house-a", screenIntent: "signature pad",
      reason: "no signature organ", customLocWritten: 80 } }), "result", "isError"), undefined);
    assert.equal(field(toolText(await rpc(5, "tools/call", { name: "ui_bank_stats", arguments: {} })), "coverage", "gaps"), 1);
    const onDisk = parseGapLog(await readFile(join(root, ".siso", "ui-bank-gaps.jsonl"), "utf8"));
    assert.equal(onDisk.receipts.length, 1);
    assert.deepEqual(onDisk.rejected, []);
    assert.equal(stderr, "", "nothing leaks to stderr on the happy path");
  } finally {
    child.stdin.end();
    await new Promise((done) => { child.once("exit", done); });
  }
  assert.equal(child.exitCode, 0);
});

test("cli: --query, --spec-template, --validate, --log-gap and --stats work without the protocol", { timeout: 20_000 }, async () => {
  const opts = { cwd: root, env: { ...process.env, SISO_UI_BANK_ROOT: root } };
  const q = await run(process.execPath, [BIN, "--query", "patient intake wizard", "--fields", "name,email,plan"], opts);
  assert.equal(field(JSON.parse(q.stdout), "spec", "organ"), "form-wizard");
  const t = await run(process.execPath, [BIN, "--spec-template", "kpi-telemetry-strip", "--entity", "week_stat", "--fields",
    "week,revenue,active_projects"], opts);
  assert.deepEqual(JSON.parse(t.stdout), { id: "week-stat-kpi", title: "Week stat", organ: "kpi-telemetry-strip", entity: "week_stat",
    capability: "week_stat:list", bind: { date: "week" }, metrics: [{ field: "revenue" }, { field: "active_projects" }] });
  const v = await run(process.execPath, [BIN, "--validate", join(ROOT, "examples", "agency-ops", "screens", "pulse.spec.json"), join(ROOT, "examples",
    "agency-ops", "edg.json")], opts);
  assert.equal(field(JSON.parse(v.stdout), "organ"), "kpi-telemetry-strip");
  await run(process.execPath, [BIN, "--log-gap", JSON.stringify({ repoId: "house-b", screenIntent: "signature capture", reason: "no organ",
    customLocWritten: 60 })], opts);
  const s = await run(process.execPath, [BIN, "--stats"], opts);
  assert.equal(field(JSON.parse(s.stdout), "coverage", "gaps"), 2, "the stdio test's gap plus this one");
  await assert.rejects(run(process.execPath, [BIN, "--spec-template", "nope"], opts), (error: unknown) => field(error, "code") === 1);
});
