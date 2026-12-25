import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "../packages/contract/index.ts";
import { EXAMPLE_APPS, loadExample } from "../bin/build-examples.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXPECTED: Readonly<Record<string, { dna: string; organs: readonly string[] }>> = {
  "agency-ops": { dna: "linear-app", organs: ["record-table", "ledger-money-view", "approval-queue", "kpi-telemetry-strip"] },
  "atelier-os": { dna: "claude", organs: ["record-table", "entity-detail-drawer", "form-wizard"] },
  "clinic-portal": { dna: "stripe", organs: ["form-wizard", "approval-queue", "kpi-telemetry-strip"] },
};
const organOf = (html: string): string => /data-organ-root="([a-z-]+)"/.exec(html)?.[1] ?? "";

describe("examples: people read names, not ids", () => {
  it("a commission shows its patron's name in the list and in the record", () => {
    const page = loadExample("atelier-os").files["commissions.html"] ?? "";
    assert.doesNotMatch(page, />p-\d+</);
    assert.match(page, /data-key="patron"/);
  });
});

describe("examples: three multi-organ apps from tiny JSON", () => {
  it("ships exactly the three apps", () => assert.deepEqual(EXAMPLE_APPS, Object.keys(EXPECTED)));
  for (const [app, want] of Object.entries(EXPECTED)) {
    describe(app, () => {
      const compiled = loadExample(app);
      const pages = Object.entries(compiled.files).filter(([n]) => n.endsWith(".html") && n !== "index.html");
      it(`uses the ${want.dna} DNA and exactly its organs`, () => {
        assert.equal(compiled.dna.id, want.dna);
        assert.deepEqual(pages.map(([, html]) => organOf(html)).toSorted(), want.organs.toSorted());
        for (const [, html] of pages) assert.ok(html.includes(`data-dna="${want.dna}"`));
      });
      it("every page is complete, landmarked, responsive and has a React twin", () => {
        for (const [name, html] of pages) {
          for (const needle of ['name="viewport"', 'role="banner"', "<main ", "@media (max-width: 640px)", "data-testid=\"screen-",
            "data-organ=\""]) assert.ok(html.includes(needle), `${name}: ${needle}`);
          assert.equal(html.match(/<h1>/g)?.length, 1, `${name}: one h1`);
          assert.doesNotMatch(html, /<script|undefined|NaN|\[object Object\]/, name);
        }
        const tsx = Object.keys(compiled.files).filter((n) => n.endsWith(".tsx"));
        assert.equal(tsx.length, pages.length);
        for (const n of tsx) assert.doesNotMatch(compiled.files[n] ?? "", /\bany\b|useEffect/, n);
      });
      it("compiles byte-identically twice", () => {
        assert.deepEqual(loadExample(app).files, compiled.files);
      });
      it("screen specs stay small (the token killer)", () => {
        const dir = join(ROOT, "examples", app, "screens");
        for (const f of readdirSync(dir)) {
          const lines = readFileSync(join(dir, f), "utf8").trim().split("\n").length;
          assert.ok(lines <= 35, `${f} has ${lines} lines`);
        }
      });
    });
  }
});

describe("examples: generic tenants only", () => {
  it("every EDG v2 schema is a generic tenant and its tenant column is <schema>_id", () => {
    for (const app of EXAMPLE_APPS) {
      const edg = parseJson(readFileSync(join(ROOT, "examples", app, "edg.json"), "utf8"));
      const schema = typeof edg === "object" && edg !== null && "schema" in edg ? String(edg.schema) : "";
      const tenant = typeof edg === "object" && edg !== null && "tenant" in edg ? String(edg.tenant) : "";
      assert.ok(["acme", "atelier", "clinic", "roastery"].includes(schema), `${app}: ${schema}`);
      assert.equal(tenant, `${schema}_id`, app);
    }
  });
});
