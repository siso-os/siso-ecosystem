// The repo obeys its walls, and every wall is proven by a planted violation it must catch.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRepo, checkSource, codeOnly, repoFiles } from "../bin/laws.ts";
import type { LawId } from "../bin/laws.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const lawsIn = (file: string, src: string, deny: readonly string[] = []): LawId[] => checkSource(file, src, deny).map((f) => f.law);

describe("laws: the repo is clean", () => {
  it("zero findings across every tracked file", () => {
    const findings = checkRepo(ROOT);
    assert.deepEqual(findings.map((f) => `${f.file}:${f.line} [${f.law}] ${f.issue}`), []);
  });
  it("AGENTS.md stays under 3 KB and package.json has no runtime dependencies", () => {
    assert.ok(readFileSync(join(ROOT, "AGENTS.md")).byteLength < 3072);
    const pkg: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.ok(typeof pkg === "object" && pkg !== null && "dependencies" in pkg);
    assert.deepEqual(pkg.dependencies, {});
    assert.ok("engines" in pkg && JSON.stringify(pkg.engines).includes(">=22.18"));
  });
  it("every package has a door and every organ folder has a core and a door", () => {
    const files = new Set(repoFiles(ROOT));
    for (const p of ["contract", "dna", "organs", "compiler", "shared", "genome", "mcp", "gate",
      "crucible"]) assert.ok(files.has(`packages/${p}/index.ts`), p);
    for (const o of ["record-table", "ledger-money-view", "entity-detail-drawer", "approval-queue", "kpi-telemetry-strip", "form-wizard"]) {
      assert.ok(files.has(`packages/organs/${o}/index.ts`), o);
      assert.ok([...files].some((f) => f.startsWith(`packages/organs/${o}/`) && f.endsWith(".core.ts") && !f.endsWith("render.core.ts")), `${
        o} state core`);
    }
  });
  it("no submodules and no file over 256 KiB", () => {
    assert.ok(!repoFiles(ROOT).includes(".gitmodules"));
  });
});

describe("laws: planted violations are caught", () => {
  it("any, non-null and suppressions", () => {
    assert.ok(lawsIn("packages/x/a.ts", "const v: any = 1;").includes("no-any"));
    assert.ok(lawsIn("packages/x/a.ts", "const v = y as any;").includes("no-any"));
    assert.ok(lawsIn("packages/x/a.ts", "const n = maybe!.length;").includes("no-non-null"));
    assert.ok(lawsIn("packages/x/a.ts", "use(list[0]!);").includes("no-non-null"));
    assert.ok(lawsIn("packages/x/a.ts", ["// @ts", "ignore\nx();"].join("-")).includes("no-suppression"));
    assert.deepEqual(lawsIn("packages/x/a.ts", 'if (a !== b && !c) say("any! ok");'), [], "inequality, negation and strings are fine");
  });
  it(".only / .skip / .todo and fixed sleeps in tests", () => {
    assert.ok(lawsIn("test/a.test.ts", "it.only('x', () => {});").includes("no-focus-skip"));
    assert.ok(lawsIn("test/a.test.ts", "describe.skip('x', () => {});").includes("no-focus-skip"));
    assert.ok(lawsIn("test/a.test.ts", "it('x', { skip: true }, () => {});").includes("no-focus-skip"));
    assert.ok(lawsIn("test/a.test.ts", "await new Promise((r) => setTimeout(r, 50));").includes("no-sleep"));
  });
  it("impure cores", () => {
    for (const src of ["const t = Date.now();", "const d = new Date();", "Math.random()", 'import { readFileSync } from "node:fs";', "process.env.X",
      "await fetch(url)"]) {
      assert.ok(lawsIn("packages/x/thing.core.ts", src).includes("pure-core"), src);
    }
    assert.deepEqual(lawsIn("bin/tool.ts", "const t = Date.now();"), [], "bin/ may do I/O");
  });
  it("imports that skip a package door", () => {
    assert.ok(lawsIn("packages/compiler/a.core.ts", 'import { x } from "../organs/record-table/table.core.ts";').includes("door-import"));
    assert.ok(lawsIn("test/a.test.ts", 'import { x } from "../packages/dna/palette.core.ts";').includes("door-import"));
    assert.deepEqual(lawsIn("packages/compiler/a.core.ts", 'import { x } from "../organs/index.ts";'), []);
    assert.deepEqual(lawsIn("packages/organs/a/b.core.ts", 'import { x } from "../shared.core.ts";'), [], "inside a package is free");
  });
  it("float money helpers in money packages", () => {
    assert.ok(lawsIn("packages/organs/x.core.ts", "const v = parseFloat(text);").includes("float-money"));
    assert.ok(lawsIn("packages/contract/x.core.ts", "return amount.toFixed(2);").includes("float-money"));
  });
  it("credentials and private deny-list terms", () => {
    const fakeKey = ["sk", "live", "x".repeat(16)].join("_");
    const fakeHeader = ["-----BEGIN RSA", "PRIVATE", "KEY-----"].join(" ");
    for (const sample of [fakeKey, fakeHeader]) assert.deepEqual(lawsIn("README.md", sample), ["no-secret"]);
    assert.ok(lawsIn("examples/a/data.json", '{"client":"Zebra Holdings"}', ["zebra holdings"]).includes("deny-term"));
  });
  it("codeOnly blanks strings and comments but keeps line structure", () => {
    const src = 'const a = "x!.y"; // y!.z\nconst b = `t!.u`;';
    const code = codeOnly(src);
    assert.equal(code.split("\n").length, 2);
    assert.doesNotMatch(code, /!\./);
  });
});
