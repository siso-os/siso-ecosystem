// Day-0 self-check. This repo owns it and can run it with plain node --test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createHandler, GRAPH, ROUTES } from "../edg/out/handler.ts";
import { createEdgClient, ENTITIES } from "../ui/index.ts";

const root = new URL("../", import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, root), "utf8");
function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return { ...value };
}
function parseJson(rel: string): Record<string, unknown> {
  const value: unknown = JSON.parse(read(rel));
  return record(value);
}

test("cockpit: upstream.lock pins every rendered file and claims zero agency runtime deps", () => {
  const lock = parseJson("cockpit/upstream.lock");
  assert.equal(lock["agencyRuntimeDeps"], 0);
  const files = Object.entries(record(lock["files"]));
  assert.ok(files.length >= 3);
  for (const [name, hash] of files) assert.equal(createHash("sha256").update(read(`cockpit/${name}`)).digest("hex"), hash, name);
});

test("money: spend caps are whole cents and every hired module starts in twin mode", () => {
  const cap = parseJson("cost-cap.json");
  assert.ok(Number.isSafeInteger(cap["dailyCapCents"]) && Number.isSafeInteger(cap["monthlyCapCents"]));
  assert.equal(cap["onExceed"], "refuse");
  const modules = parseJson("modules.json")["modules"];
  assert.ok(Array.isArray(modules) && modules.length > 0);
  for (const m of modules) assert.equal(record(m)["mode"], "twin");
});

test("commit: git tracks every prod entrypoint and the EDG proof is green", () => {
  const r = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const tracked = new Set(r.stdout.split("\0"));
  const entries = parseJson("gates.config.json")["prodEntrypoints"];
  assert.ok(Array.isArray(entries));
  for (const p of ["edg/out/handler.ts", "ui/index.ts"]) assert.ok(entries.includes(p), p);
  for (const p of entries) assert.ok(typeof p === "string" && tracked.has(p), String(p));
  assert.equal(parseJson("edg/out/proof.json")["ok"], true);
});

test("the handler and UI client load together and expose the same entities", () => {
  assert.equal(typeof createHandler, "function");
  assert.ok(ROUTES.length > 0);
  const sdk = createEdgClient({ baseUrl: "https://example.invalid" });
  assert.deepEqual(Object.keys(sdk), Object.keys(GRAPH.entities));
  for (const [name, meta] of Object.entries(ENTITIES)) assert.equal(GRAPH.entities[name]?.path, meta.path);
});
