// UI recipe proofs: the bundle emitted from an EDG graph (1) type-checks under strict tsc --noEmit,
// (2) never names a planted `secret` field anywhere, (3) renders `pii` masked for tiers without the
// capability, (4) decodes sync/HTTP rows through the field allowlist, (5) enforces cookie, CSRF,
// tenant-epoch and role mapping in the Better Auth adapter. Emitted modules are imported for real.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EdgRefusal } from "../edg/index.ts";
import { CANONICAL_UI_ORGANS, emitUiRecipe, evaluateOrganPromotion } from "./index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC = readFileSync(join(HERE, "../edg/examples/cafe-ops.edg.json"), "utf8");
const SENTINEL = "vault_sentinel_zq81";

type Json = { [key: string]: unknown };
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
function plantSecret(text: string, grant: boolean): string {
  const spec: unknown = JSON.parse(text);
  assert.ok(isJson(spec));
  const ents = spec["entities"];
  assert.ok(isJson(ents));
  for (const name of ["customer", "order"]) {
    const e = ents[name];
    assert.ok(isJson(e));
    const fields = e["fields"];
    assert.ok(isJson(fields));
    fields[SENTINEL] = "text secret nullable";
    if (grant && name === "order") e["rules"] = [...(Array.isArray(e["rules"]) ? e["rules"] : []), `allow owner get ${SENTINEL} @cafe`];
  }
  return JSON.stringify(spec);
}

/** Call an export of an emitted module (imported as unknown) without casting it. */
function callable(v: unknown): (...args: readonly unknown[]) => unknown {
  if (typeof v !== "function") return assert.fail("expected a function export");
  return (...args) => {
    const out: unknown = Reflect.apply(v, undefined, args);
    return out;
  };
}

function write(dir: string, files: ReadonlyMap<string, string>): void {
  for (const [rel, text] of files) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

function findUp(rel: string): string | null {
  for (let d = HERE; ; d = dirname(d)) {
    if (existsSync(join(d, rel))) return join(d, rel);
    if (dirname(d) === d) return null;
  }
}

/** A minimal React 19 type surface (only what the recipe uses), for hosts without @types/react installed. */
const REACT_SURFACE = `declare module "react" {
  export interface ReactElement { readonly type: unknown; readonly props: unknown; readonly key: string | null }
  export type ReactNode = ReactElement | string | number | boolean | null | undefined | Iterable<ReactNode>;
  export interface FormEvent<T = Element> { preventDefault(): void; readonly currentTarget: T }
  export function useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T;
}
declare module "react/jsx-runtime" {
  import type { ReactElement } from "react";
  export namespace JSX {
    type Element = ReactElement;
    interface ElementChildrenAttribute { children: unknown }
    interface IntrinsicAttributes { key?: string | number | null | undefined }
    interface IntrinsicElements { [tag: string]: { [attribute: string]: unknown } }
  }
  export function jsx(type: unknown, props: unknown, key?: unknown): ReactElement;
  export function jsxs(type: unknown, props: unknown, key?: unknown): ReactElement;
  export const Fragment: unique symbol;
}
`;

/** Just enough of React's runtime to call the emitted components and read what they would show. */
const REACT_RUNTIME = "export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = 'fragment';";

/** What a visitor would read: the text, with [role] or [button] before the parts that carry one. */
function read(el: unknown): string {
  if (Array.isArray(el)) return el.map(read).join("");
  if (!isJson(el)) return typeof el === "string" || typeof el === "number" ? String(el) : "";
  const { type, props } = el;
  if (typeof type === "function") return read(callable(type)(props));
  if (!isJson(props)) return "";
  const mark = type === "button" ? `[button${props["disabled"] === true ? " off" : ""}] ` : typeof props["role"] === "string" ? `[${props["role"]}] ` : "";
  return `${mark}${read(props["children"])}`;
}

describe("ui-recipes: compiled UI / auth / sync bundle", () => {
  it("is deterministic and refuses to exist for a graph the EDG prover refuses", () => {
    const a = emitUiRecipe(SPEC);
    const b = emitUiRecipe(SPEC);
    assert.deepEqual([...a.files.entries()], [...b.files.entries()]);
    assert.deepEqual([...a.files.keys()].toSorted(), [
      "auth.ts", "client.ts", "fields.ts", "hooks.ts", "index.ts", "react.ts", "sync.ts", "types.ts",
      "views/CustomerViews.tsx", "views/OrderViews.tsx", "views/primitives.tsx",
    ]);
    assert.throws(() => emitUiRecipe(plantSecret(SPEC, true)), (e: unknown) => e instanceof EdgRefusal && e.message.includes(SENTINEL));
  });

  it("the default entry loads without React and the optional adapter owns hooks and views", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-entry-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { files } = emitUiRecipe(SPEC);
    const core = emitUiRecipe(SPEC, { react: false }).files;
    assert.deepEqual([...core.keys()].toSorted(), ["auth.ts", "client.ts", "fields.ts", "index.ts", "sync.ts", "types.ts"]);
    for (const [path, body] of core) assert.equal(files.get(path), body);
    assert.match(files.get("react.ts") ?? "", /hooks\.ts[\s\S]*OrderViews\.tsx/);
    write(dir, files);
    const api: unknown = await import(pathToFileURL(join(dir, "index.ts")).href);
    assert.ok(isJson(api) && typeof api["createEdgClient"] === "function" && !("useEntityRows" in api));
  });

  it("emitted TS/TSX compiles under strict tsc, and a list that waits, failed or is empty reads differently", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-tsc-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    write(dir, emitUiRecipe(SPEC).files);
    const tsc = process.env["TSC_BIN"] ?? findUp("node_modules/.bin/tsc");
    assert.ok(tsc !== null && existsSync(tsc), "tsc not found (set TSC_BIN or install typescript)");
    const realTypes = process.env["REACT_TYPES_ROOT"]; // a node_modules dir holding @types/react + csstype
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    if (realTypes !== undefined && realTypes !== "") {
      symlinkSync(join(realTypes, "@types/react"), join(dir, "node_modules/@types/react"));
      symlinkSync(join(realTypes, "csstype"), join(dir, "node_modules/csstype"));
    } else {
      writeFileSync(join(dir, "react-surface.d.ts"), REACT_SURFACE);
    }
    const base: unknown = JSON.parse(readFileSync(join(HERE, "../../tsconfig.json"), "utf8"));
    assert.ok(isJson(base) && isJson(base["compilerOptions"]));
    const compilerOptions = {
      ...base["compilerOptions"], lib: ["es2023", "dom", "dom.iterable"], types: [], jsx: "react-jsx",
      noEmit: false, outDir: "js", rootDir: ".", rewriteRelativeImportExtensions: true,
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["**/*.ts", "**/*.tsx"], exclude: ["node_modules", "js"] }));
    const out = (() => {
      try {
        return execFileSync(tsc, ["-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
      } catch (e) {
        const stdout = isJson(e) && typeof e["stdout"] === "string" ? e["stdout"] : String(e);
        return assert.fail(`tsc failed:\n${stdout}`);
      }
    })();
    assert.equal(out.trim(), "");

    const react = join(dir, "node_modules/react");
    mkdirSync(react, { recursive: true });
    writeFileSync(join(react, "package.json"), JSON.stringify({ name: "react", type: "module", exports: { "./jsx-runtime": "./jsx-runtime.js" } }));
    writeFileSync(join(react, "jsx-runtime.js"), REACT_RUNTIME);
    const views: unknown = await import(pathToFileURL(join(dir, "js/views/OrderViews.js")).href);
    assert.ok(isJson(views));
    const show = (view: string, props: Json): string => read(callable(views[view])({ tier: "owner", ...props }));
    const onRetry = (): undefined => undefined;
    for (const view of ["OrderList", "OrderBoard"]) {
      assert.equal(show(view, { rows: "waiting" }), "[status] Getting the orders…");
      assert.equal(show(view, { rows: "failed" }), "[alert] We could not get the orders.");
      assert.equal(show(view, { rows: "failed", onRetry }), "[alert] We could not get the orders.[button] Try again");
    }
    assert.equal(show("OrderList", { rows: [] }), "No orders yet.");
    assert.match(show("OrderBoard", { rows: [] }), /\(0\)/, "an empty board is a true zero, so its lanes may say so");
    const lanes = show("OrderBoard", { rows: [{ id: "o1", status: "ready" }, { id: "o2", status: null }, { id: "o3" }] });
    assert.match(lanes, /ready \(1\).*\(none\) \(2\)/, "a row without a status, or with one this tier may not read, still stands somewhere");
    assert.doesNotMatch(show("OrderBoard", { rows: [{ id: "o1", status: "ready" }] }), /none/);
    assert.match(show("OrderList", { rows: [{ id: "o1", status: "ready", total_minor: 780, currency: "GBP" }] }), /ready.*7\.80 GBP/);

    const sent: unknown[] = [];
    const form = { mode: "create", onSubmit: (v: unknown) => { sent.push(v); } };
    assert.match(show("OrderForm", form), /\[button\] Create$/);
    assert.match(show("OrderForm", { ...form, busy: true }), /\[button off\] Saving…$/);
    assert.match(show("OrderForm", { ...form, problem: "The shop is closed." }), /\[alert\] The shop is closed\.\[button\] Create$/);
    const press = (props: Json, valid: boolean): number => {
      const outer: unknown = callable(views["OrderForm"])({ tier: "owner", ...form, ...props });
      assert.ok(isJson(outer) && isJson(outer["props"]));
      const inner: unknown = callable(outer["type"])(outer["props"]);
      assert.ok(isJson(inner) && isJson(inner["props"]));
      let asked = 0;
      const currentTarget = { reportValidity: () => { asked++; return valid; } };
      callable(inner["props"]["onSubmit"])({ preventDefault: () => undefined, currentTarget });
      return asked;
    };
    assert.equal(press({}, false), 1, "a value that does not fit is said at its field");
    assert.equal(press({ busy: true }, false), 0, "a second press while saving does nothing");
    assert.deepEqual(sent, []);
  });

  it("the client says how a request failed, and never turns a bad answer into an empty list", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-client-"));
    let answer: readonly [number, string] | null = null;
    let why = "";
    const server = createServer((_req, res) => {
      if (answer !== null) res.writeHead(answer[0]).end(answer[1]); // null: never answered
    });
    await new Promise<void>((ok) => { server.listen(0, "127.0.0.1", ok); });
    t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
    const at = server.address();
    assert.ok(typeof at === "object" && at !== null);
    write(dir, emitUiRecipe(SPEC, { react: false }).files);
    const c: unknown = await import(pathToFileURL(join(dir, "client.ts")).href);
    assert.ok(isJson(c));
    const orders = (baseUrl: string, timeoutMs: number): Json => {
      const client: unknown = callable(c["createEdgClient"])({ baseUrl, timeoutMs });
      assert.ok(isJson(client) && isJson(client["order"]));
      return client["order"];
    };
    const here = `http://127.0.0.1:${at.port}`;
    const ask = async (what: string, given: readonly [number, string] | null, args: readonly unknown[] = [], timeoutMs = 5000): Promise<unknown> => {
      answer = given;
      try {
        return await callable(orders(here, timeoutMs)[what])(...args);
      } catch (e) {
        if (!isJson(e)) return assert.fail(String(e));
        why = String(e["message"]);
        return `${String(e["status"])} ${String(e["code"])}`;
      }
    };
    assert.deepEqual(await ask("list", [200, '{"data":[],"meta":{"nextCursor":null}}']), { rows: [], nextCursor: null });
    assert.equal(await ask("list", [200, '{"message":"welcome to the cafe wifi"}']), "200 bad_answer");
    assert.equal(await ask("list", [200, "<h1>Sign in to the wifi</h1>"]), "200 bad_answer");
    assert.match(why, /SyntaxError/, "the reason it could not be read is kept");
    assert.equal(await ask("list", [502, "<h1>Bad gateway</h1>"]), "502 http_error");
    assert.equal(await ask("list", [403, '{"error":{"code":"forbidden","message":"not yours"}}']), "403 forbidden");
    assert.equal(await ask("list", null, [], 60), "0 no_answer");
    assert.equal(await ask("get", [200, '{"data":null}'], ["o1"]), "200 bad_answer");
    assert.deepEqual(await ask("get", [200, '{"data":{"id":"o1","status":"ready"}}'], ["o1"]), { id: "o1", status: "ready" });
    assert.equal(await ask("remove", [204, ""], ["o1", { idempotencyKey: "k1" }]), undefined);
  });

  it("a planted secret field never appears in any emitted file (nor do the spec's own secrets)", () => {
    const r = emitUiRecipe(plantSecret(SPEC, false));
    const bundle = [...r.files.values()].join("\n");
    for (const secret of [SENTINEL, "card_token", "payment_ref"]) assert.equal(bundle.includes(secret), false, `${secret} leaked`);
    assert.ok(bundle.includes("pickup_note") && bundle.includes("phone"), "pii fields are part of the contract (masked, not dropped)");
  });

  it("pii renders masked for non-privileged tiers and in clear for privileged or data-subject tiers", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-run-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    write(dir, emitUiRecipe(SPEC).files);
    const f: unknown = await import(pathToFileURL(join(dir, "fields.ts")).href);
    assert.ok(isJson(f) && typeof f["displayValue"] === "function" && typeof f["listColumns"] === "function");
    const display = (entity: string, field: string, row: Json, tier: string): unknown => callable(f["displayValue"])(entity, field, row, tier);
    const cols = (entity: string, tier: string): unknown => callable(f["listColumns"])(entity, tier);
    const row = { id: "c0000000-0000-4000-8000-000000000001", display_name: "Drill One", phone: "+1-555-0101", loyalty_minor: 1234 };
    const mask = f["PII_MASK"];
    assert.equal(display("customer", "phone", row, "barista"), mask);
    assert.equal(display("customer", "phone", row, "anonymous"), mask);
    assert.equal(display("order", "pickup_note", { pickup_note: "window" }, "barista"), mask);
    assert.equal(display("customer", "phone", row, "owner"), "+1-555-0101");
    assert.equal(display("customer", "phone", row, "customer"), "+1-555-0101", "the data-subject tier sees its own pii");
    assert.equal(display("customer", "display_name", row, "barista"), "Drill One");
    assert.equal(display("customer", "loyalty_minor", { ...row, currency: "GBP" }, "owner"), "12.34 GBP");
    assert.equal(display("customer", "card_token", { card_token: "tok" }, "owner"), "—", "a secret key is never rendered, even if present");
    assert.deepEqual(cols("customer", "barista"), ["id", "display_name", "phone", "email"], "pii columns stay (masked) for layout");
    const views = readFileSync(join(dir, "views/OrderViews.tsx"), "utf8") + readFileSync(join(dir, "views/primitives.tsx"), "utf8");
    assert.doesNotMatch(views, /\.(phone|email|pickup_note)\b/, "views never touch a pii value directly; displayValue is the only path");
  });

  it("reactive WAL-sync store decodes through the allowlist and applies changes once, in LSN order", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-sync-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    write(dir, emitUiRecipe(SPEC).files);
    const s: unknown = await import(pathToFileURL(join(dir, "sync.ts")).href);
    assert.ok(isJson(s) && typeof s["subscribeEntity"] === "function");
    let push: (c: Json) => void = () => assert.fail("transport not opened");
    let channel: unknown = null;
    const transport = { open: (ch: unknown, on: (c: Json) => void) => { channel = ch; push = on; return () => undefined; } };
    const store: unknown = callable(s["subscribeEntity"])(transport, "order", "tenant-1", []);
    assert.ok(isJson(store) && typeof store["subscribe"] === "function" && typeof store["getSnapshot"] === "function");
    const snapshot = (): unknown[] => {
      const v: unknown = callable(store["getSnapshot"])();
      return Array.isArray(v) ? v : [];
    };
    let notified = 0;
    callable(store["subscribe"])(() => { notified++; });
    assert.deepEqual(channel, { entity: "order", tenantId: "tenant-1", fromLsn: null });
    const id = "a0000000-0000-4000-8000-000000000001";
    push({ lsn: "0/16B3748", entity: "order", op: "insert", id, row: { id, status: "placed", total_minor: 780, payment_ref: "pay_x", injected: 1 } });
    push({ lsn: "0/16B3748", entity: "order", op: "update", id, row: { id, status: "ready" } }); // duplicate LSN: dropped
    push({ lsn: "0/16B3700", entity: "order", op: "update", id, row: { id, status: "ready" } }); // stale: dropped
    push({ lsn: "0/16B3750", entity: "customer", op: "insert", id, row: { id } }); // other entity: ignored
    assert.deepEqual(snapshot(), [{ id, status: "placed", total_minor: 780 }], "secret and unknown keys never enter the store");
    push({ lsn: "1/0", entity: "order", op: "update", id, row: { id, status: "ready", total_minor: 7.8 } });
    assert.deepEqual(snapshot(), [{ id, status: "ready" }], "a float in a money field is dropped by the decoder");
    push({ lsn: "1/10", entity: "order", op: "delete", id, row: null });
    assert.deepEqual(snapshot(), []);
    assert.equal(notified, 3);
    assert.equal(callable(store["lastLsn"])(), "1/10");
  });

  it("Better Auth adapter: session cookie, CSRF, expiry, tenant epoch and role -> tier are enforced", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-auth-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const files = emitUiRecipe(SPEC).files;
    write(dir, files);
    const auth = files.get("auth.ts") ?? "";
    assert.doesNotMatch(auth, /(secret|token|password)\s*[:=]\s*["'`][^"'`]{8,}/i, "no hardcoded secrets");
    const m: unknown = await import(pathToFileURL(join(dir, "auth.ts")).href);
    assert.ok(isJson(m) && typeof m["createAuthAdapter"] === "function" && typeof m["requireAuthSecret"] === "function");
    assert.throws(() => callable(m["requireAuthSecret"])({ BETTER_AUTH_SECRET: "short" }), /at least 32/);
    const epochs = new Map([["t1", 4]]);
    const session = (n: number, expiresAt: string, tenantEpoch: number, role: string): Json => ({
      session: { id: `s${n}`, userId: `u${n}`, expiresAt, tenantId: "t1", tenantEpoch }, user: { id: `u${n}`, role },
    });
    const sessions = new Map<string, Json>([
      ["good", session(1, "2026-12-31T00:00:00Z", 4, "staff")],
      ["stale", session(2, "2026-12-31T00:00:00Z", 3, "staff")],
      ["expired", session(3, "2026-01-01T00:00:00Z", 4, "staff")],
      ["rogue", session(4, "2026-12-31T00:00:00Z", 4, "intruder")],
    ]);
    const make = (cfg: Json): unknown => callable(m["createAuthAdapter"])(cfg);
    const cfg: Json = {
      getSession: (h: { get(n: string): string | null }) => Promise.resolve(sessions.get(/session_token=(\w+)/.exec(h.get("cookie") ?? "")?.[1] ?? "") ?? null),
      tenantEpoch: (tid: string) => Promise.resolve(epochs.get(tid) ?? 0),
      trustedOrigins: ["https://app.example.invalid"],
      roleToTier: { staff: "barista" },
      anonymousTenant: () => "t1",
      now: () => Date.parse("2026-12-10T00:00:00Z"),
    };
    assert.throws(() => make({ ...cfg, roleToTier: { staff: "anonymous" } }), /not an authenticated tier/);
    assert.throws(() => make({ ...cfg, roleToTier: { staff: "superuser" } }), /not an authenticated tier/);
    const adapter = make(cfg);
    assert.ok(isJson(adapter) && typeof adapter["resolveActor"] === "function");
    const resolve = async (method: string, headers: { [k: string]: string }): Promise<Json> => {
      const r: unknown = await callable(adapter["resolveActor"])({ method, headers: { get: (n: string) => headers[n] ?? null } });
      assert.ok(isJson(r));
      return r;
    };
    const cook = (name: string, val: string): { [k: string]: string } => ({ cookie: `${name}=${val}` });
    const ok = await resolve("GET", cook("__Secure-better-auth.session_token", "good"));
    assert.deepEqual(ok, { ok: true, actor: { tier: "barista", tenantId: "t1", subjectId: "u1", teamId: null, assignedIds: [] } });
    const csrfCookie = ["better-auth.session_token=good", "better-auth.csrf_token=abc123"].join("; ");
    assert.equal((await resolve("POST", { cookie: csrfCookie }))["code"], "csrf_origin");
    assert.equal((await resolve("POST", { cookie: csrfCookie, origin: "https://evil.example.invalid", "x-csrf-token": "abc123" }))["code"], "csrf_origin");
    assert.equal((await resolve("POST", { cookie: csrfCookie, origin: "https://app.example.invalid", "x-csrf-token": "abc124" }))["code"], "csrf_token");
    assert.equal((await resolve("POST", { cookie: csrfCookie, origin: "https://app.example.invalid", "x-csrf-token": "abc123" }))["ok"], true);
    assert.equal((await resolve("GET", cook("better-auth.session_token", "stale")))["code"], "session_revoked");
    assert.equal((await resolve("GET", cook("better-auth.session_token", "expired")))["code"], "session_expired");
    assert.equal((await resolve("GET", cook("better-auth.session_token", "rogue")))["code"], "role_not_mapped");
    assert.equal((await resolve("GET", cook("better-auth.session_token", "unknown")))["code"], "unauthenticated");
    const anon = await resolve("GET", {});
    assert.deepEqual(anon["actor"], { tier: "anonymous", tenantId: "t1", subjectId: null, teamId: null, assignedIds: [] });
  });

  it("typed client sends Idempotency-Key + CSRF with a timeout signal and decodes through the allowlist", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ui-recipe-client-"));
    const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    t.after(() => {
      if (original !== undefined) Object.defineProperty(globalThis, "fetch", original);
      rmSync(dir, { recursive: true, force: true });
    });
    write(dir, emitUiRecipe(SPEC).files);
    const seen: { url: string; headers: Json; signal: boolean }[] = [];
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers: unknown = init?.headers;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, headers: isJson(headers) ? headers : {}, signal: init?.signal instanceof AbortSignal });
      const data = { id: "c0000000-0000-4000-8000-000000000001", display_name: "Drill", card_token: "tok_x" };
      const body = { data, meta: { requestId: "r1", nextCursor: null } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 201, headers: { "content-type": "application/json" } }));
    };
    const m: unknown = await import(pathToFileURL(join(dir, "client.ts")).href);
    assert.ok(isJson(m) && typeof m["createEdgClient"] === "function");
    const client: unknown = callable(m["createEdgClient"])({ baseUrl: "https://api.example.invalid", csrfToken: () => "csrf-1" });
    assert.ok(isJson(client) && isJson(client["customer"]) && typeof client["customer"]["create"] === "function");
    const created: unknown = await callable(client["customer"]["create"])({ display_name: "Drill" }, { idempotencyKey: "k-1" });
    assert.deepEqual(created, { id: "c0000000-0000-4000-8000-000000000001", display_name: "Drill" });
    assert.equal(seen[0]?.url, "https://api.example.invalid/customers");
    assert.equal(seen[0]?.headers["idempotency-key"], "k-1");
    assert.equal(seen[0]?.headers["x-csrf-token"], "csrf-1");
    assert.equal(seen[0]?.signal, true);
  });
});

describe("15-Organ UI Bank promotion contract", () => {
  it("enforces WCAG AA, 390/1280 viewports, zero ARIA errors, and k-monotone deflation", () => {
    assert.equal(CANONICAL_UI_ORGANS.length, 15);
    const base = { id: "RecordTable@1.0.0", passRate: 1, mutantKills: 12, lines: 220, latencyMs: 40 };
    const good = evaluateOrganPromotion(base, {
      organ: "RecordTable", version: "1.1.0", wcagContrastMin: 7.1, mobile390Pass: true, desktop1280Pass: true, ariaErrors: 0,
      metrics: { id: "RecordTable@1.1.0", passRate: 1, mutantKills: 12, lines: 185, latencyMs: 38 },
    });
    assert.equal(good.admitted, true);
    const lowContrast = evaluateOrganPromotion(base, {
      organ: "RecordTable", version: "1.1.0", wcagContrastMin: 3.2, mobile390Pass: true, desktop1280Pass: true, ariaErrors: 0,
      metrics: { id: "RecordTable@1.1.0", passRate: 1, mutantKills: 12, lines: 185, latencyMs: 38 },
    });
    assert.equal(lowContrast.admitted, false);
    assert.match(lowContrast.reason, /REJECT_WCAG_CONTRAST/);
    const bloated = evaluateOrganPromotion(base, {
      organ: "RecordTable", version: "1.1.0", wcagContrastMin: 5.5, mobile390Pass: true, desktop1280Pass: true, ariaErrors: 0,
      metrics: { id: "RecordTable@1.1.0", passRate: 1, mutantKills: 12, lines: 340, latencyMs: 39 },
    });
    assert.equal(bloated.admitted, false);
  });
});
