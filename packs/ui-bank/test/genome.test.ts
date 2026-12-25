// The SISO App Genome verifier: all three example genomes pass; the lock catches any edit; the 85/15 escape
// ceiling rejects a dishonest bank-screen claim and classifies it hybrid; twin/live modes are enforced.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ESCAPE_CEILING_BP, MODULES_SCHEMA, MODULES_SCHEMA_V2, checkGenome, classify, lockGenome, parseBlockRef,
  parseModules } from "../packages/genome/index.ts";
import type { GenomeFiles, GenomeIssueCode } from "../packages/genome/index.ts";
import { exampleDirs, readGenome } from "../bin/genome.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);
const agency = (): GenomeFiles => readGenome(join(ROOT, "examples", "agency-ops"));
const codes = (files: GenomeFiles): GenomeIssueCode[] => [...new Set(checkGenome(files).issues.map((i) => i.code))].toSorted();
const relock = (files: GenomeFiles): GenomeFiles => ({ ...files, "genome.lock": lockGenome(files) });
const editJson = (files: GenomeFiles, name: string, edit: (v: Record<string, unknown>) => void): GenomeFiles => {
  const v: unknown = JSON.parse(files[name] ?? "{}");
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new TypeError(name);
  const rec: Record<string, unknown> = { ...v };
  edit(rec);
  return relock({ ...files, [name]: JSON.stringify(rec) });
};

describe("genome: the three example apps are complete, locked, twin-mode genomes", () => {
  it("every examples/* app passes genome check (all screens bank-screen, honest, compiled by the real compiler)", () => {
    const dirs = exampleDirs();
    assert.equal(dirs.length, 3);
    for (const d of dirs) {
      const r = checkGenome(readGenome(d));
      assert.deepEqual(r.issues, [], d);
      assert.equal(r.ok, true);
      assert.equal(r.schema, MODULES_SCHEMA);
      assert.equal(r.mode, "twin", "The Demo IS Genome v0: zero-cost twin mode");
      assert.deepEqual(r.blocks, []);
      assert.ok(r.screens.length >= 3 && r.screens.every((s) => s.class === "bank-screen" && s.module !== ""), d);
      assert.match(r.digest, /^[0-9a-f]{64}$/);
    }
  });
  it("the CLI agrees (exit 0, 3/3 ok)", async () => {
    const out = await run(process.execPath, [join(ROOT, "bin", "genome.ts"), "check"]);
    assert.match(out.stdout, /genome: 3\/3 ok/);
  });
  it("the digest is content-addressed and stable", () => {
    assert.equal(checkGenome(agency()).digest, checkGenome(agency()).digest);
    assert.notEqual(checkGenome(agency()).digest, checkGenome(readGenome(join(ROOT, "examples", "atelier-os"))).digest);
  });
});

describe("genome.lock: SHA-256 integrity", () => {
  it("a one-byte edit, a new file and a deleted file are all caught", () => {
    const g = agency();
    assert.deepEqual(codes({ ...g, "brand.json": (g["brand.json"] ?? "").replace("linear.app", "stripe") }), ["lock-mismatch"]);
    assert.ok(codes({ ...g, "screens/extra.spec.json": g["screens/pulse.spec.json"] ?? "" }).includes("lock-mismatch"), "an unlocked extra file");
    const { ["data.json"]: _gone, ...noData } = g;
    assert.ok(codes(noData).includes("lock-mismatch"));
    assert.deepEqual(codes({ ...g, "genome.lock": "{}" }), ["lock-mismatch"]);
    const { ["genome.lock"]: _lock, ...unlocked } = g;
    assert.deepEqual(codes(unlocked), ["lock-missing"]);
  });
  it("relocking after an honest edit is clean again", () => {
    const g = agency();
    assert.equal(checkGenome(relock({ ...g, "brand.json": '{ "preset": "warm-atelier" }\n' })).ok, true);
  });
});

describe("85/15 escape-hatch ceiling", () => {
  it("classify uses exact integer maths at the 15% boundary", () => {
    assert.equal(ESCAPE_CEILING_BP, 1500);
    assert.deepEqual(classify(150, 1000), { class: "bank-screen", escapeBp: 1500 });
    assert.deepEqual(classify(151, 1000), { class: "hybrid", escapeBp: 1510 });
    assert.deepEqual(classify(0, 0), { class: "bank-screen", escapeBp: 0 });
    assert.deepEqual(classify(1, 0), { class: "hybrid", escapeBp: 10000 }, "estimatedRawLoc 0 counts as 1");
  });
  it("a screen claiming bank-screen over the ceiling is rejected and honestly classified hybrid", () => {
    const g = editJson(agency(), "modules.json", (m) => {
      const screens = m["screens"];
      if (typeof screens === "object" && screens !== null) m["screens"] = { ...screens, engagements: { claim: "bank-screen", escapeSlotLoc: 200,
        estimatedRawLoc: 640 } };
    });
    const r = checkGenome(g);
    assert.equal(r.ok, false);
    assert.deepEqual(r.issues.map((i) => i.code), ["escape-ceiling"]);
    assert.match(r.issues[0]?.message ?? "", /31\.25% of raw LOC \(ceiling 15%\): it is a hybrid/);
    assert.equal(r.screens.find((s) => s.id === "engagements")?.class, "hybrid");
  });
  it("the same screen claimed honestly as hybrid passes; escape LOC without declared escapeSlots does not", () => {
    const honest = editJson(agency(), "modules.json", (m) => {
      const screens = m["screens"];
      if (typeof screens === "object" && screens !== null) m["screens"] = { ...screens, engagements: { claim: "hybrid", escapeSlotLoc: 200,
        estimatedRawLoc: 640 } };
    });
    assert.equal(checkGenome(honest).ok, true);
    const phantom = editJson(agency(), "modules.json", (m) => {
      const screens = m["screens"];
      if (typeof screens === "object" && screens !== null) m["screens"] = { ...screens, ledger: { claim: "bank-screen", escapeSlotLoc: 10,
        estimatedRawLoc: 520 } };
    });
    assert.deepEqual(codes(phantom), ["escape-mismatch"]);
  });
});

describe("modules.json: twin | live", () => {
  it("live mode needs a source per module; twin mode needs data.json", () => {
    const live = editJson(agency(), "modules.json", (m) => { m["mode"] = "live"; });
    assert.equal(checkGenome(live).ok, true, "every example module already declares its live source");
    const noSource = editJson(agency(), "modules.json", (m) => {
      m["mode"] = "live";
      m["modules"] = [{ id: "all", screens: ["engagements", "approvals", "ledger", "pulse"] }];
    });
    assert.deepEqual(codes(noSource), ["live-needs-source"]);
    const { ["data.json"]: _d, ...noData } = agency();
    assert.deepEqual(codes(relock(noData)), ["twin-needs-data"]);
  });
  it("bad modes, unassigned, doubly-assigned and unknown screens, missing claims and unknown keys are reported", () => {
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["mode"] = "demo"; })), ["bad-modules"]);
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["modules"] = [{ id: "a", screens: ["engagements", "approvals", "ledger"],
      source: "/api/a" }]; })), ["unassigned-screen"]);
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["modules"] = [{ id: "a", screens: ["engagements", "approvals", "ledger", "pulse",
      "pulse"], source: "/api/a" }]; })), ["bad-modules"]);
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["modules"] = [{ id: "a", screens: ["engagements", "approvals", "ledger", "pulse",
      "ghost"], source: "/api/a" }]; })), ["unknown-screen"]);
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["screens"] = {}; })), ["bad-modules"]);
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["theme"] = "x"; })), ["bad-modules"]);
    assert.deepEqual(codes(editJson(agency(), "modules.json", (m) => { m["modules"] = [{ id: "a", screens: ["engagements", "approvals", "ledger", "pulse"],
      source: "https://evil.example/api" }]; })), ["bad-modules"]);
  });
});

describe("genome: the real compiler is the judge of every screen", () => {
  it("a bad screen, a float-money EDG field and a failing brand contrast surface as compile issues", () => {
    const g = agency();
    const badSpec = relock({ ...g, "screens/ledger.spec.json": (g["screens/ledger.spec.json"] ?? "").replace('"amount": "amount"', '"amount": "memo"') });
    assert.ok(checkGenome(badSpec).issues.some((i) => i.code === "compile" && i.path === "screen.bind.amount"));
    const floatMoney = relock({ ...g, "edg.json": (g["edg.json"] ?? "").replace('"retainer":     "bigint minor_money',
      '"retainer":     "float minor_money') });
    assert.ok(checkGenome(floatMoney).issues.some((i) => i.code === "compile" && i.message.startsWith("[float-money]")));
    assert.deepEqual(codes(relock({ ...g, "edg.json": "{ nope" })), ["bad-json"]);
    const { ["screens/pulse.spec.json"]: _p, ["screens/ledger.spec.json"]: _l, ["screens/approvals.spec.json"]: _a, ["screens/engagements.spec.json"]: _e,
      ...noScreens } = g;
    assert.ok(codes(relock(noScreens)).includes("missing-file"));
  });
});

describe("siso.modules/2: store block pins and backward compatibility", () => {
  const v2Agency = (): GenomeFiles => editJson(agency(), "modules.json", (m) => {
    delete m["$schema"];
    m["$schema"] = MODULES_SCHEMA_V2;
    m["modules"] = [
      {
        id: "studio",
        label: "Studio Pulse",
        screens: ["pulse"],
        source: "/api/studio",
      },
      {
        schema: MODULES_SCHEMA_V2,
        id: "finance",
        screens: ["ledger"],
        source: "/api/finance",
        block: "ledger@0.1.0",
        tier: "native",
        placement: "client-box-only",
        capabilities: ["ledger.read", "ledger.post", "ledger.reconcile"],
        touchesMoney: true,
        exitDrillCompliant: true,
      },
      {
        schema: MODULES_SCHEMA_V2,
        id: "delivery",
        screens: ["engagements", "approvals"],
        source: "/api/delivery",
        block: "approvals@1.0.0",
        tier: "native",
        placement: "client-box-only",
        capabilities: ["approvals.submit", "approvals.decide"],
        touchesMoney: false,
        exitDrillCompliant: true,
      },
      {
        schema: MODULES_SCHEMA_V2,
        id: "commerce",
        block: "commerce@0.1.0",
        tier: "adapter",
        mode: "twin",
        placement: "client-box-only",
        capabilities: ["catalog.read", "catalog.write", "orders.read"],
        touchesMoney: true,
        exitDrillCompliant: true,
      },
      {
        id: "booking",
        block: "booking@0.2.0",
      },
    ];
  });

  it("parseBlockRef accepts strict <block-id>@<major>.<minor>.<patch> and rejects malformed refs", () => {
    assert.deepEqual(parseBlockRef("ledger@0.1.0"), { id: "ledger", version: "0.1.0" });
    assert.deepEqual(parseBlockRef("commerce@1.2.3"), { id: "commerce", version: "1.2.3" });
    assert.deepEqual(parseBlockRef("booking@0.0.0"), { id: "booking", version: "0.0.0" });
    assert.deepEqual(parseBlockRef("support-inbox@12.34.56"), { id: "support-inbox", version: "12.34.56" });
    for (const bad of [
      "",
      "ledger",
      "ledger@",
      "@0.1.0",
      "ledger@0.1",
      "ledger@v0.1.0",
      "ledger@01.0.0",
      "ledger@^0.1.0",
      "ledger@latest",
      "ledger@0.1.0-alpha",
      "ledger@0.1.0@extra",
      "Ledger@0.1.0",
      "bad--id@0.1.0",
      "-bad@0.1.0",
      "a-b-c-d-e-f@0.1.0",
      `${"a".repeat(41)}@0.1.0`,
      null,
      42,
    ]) {
      assert.equal(parseBlockRef(bad), null, `expected null for ${String(bad)}`);
    }
  });

  it("siso.modules/1 stays strict and rejects store block keys or plain schema", () => {
    const withBlock = editJson(agency(), "modules.json", (m) => {
      m["modules"] = [{ id: "all", screens: ["engagements", "approvals", "ledger", "pulse"], source: "/api/all", block: "ledger@0.1.0" }];
    });
    assert.deepEqual(codes(withBlock), ["bad-modules"]);
    assert.match(checkGenome(withBlock).issues[0]?.message ?? "", /unknown key "block"/);

    const plainV1 = editJson(agency(), "modules.json", (m) => {
      delete m["$schema"];
      m["schema"] = MODULES_SCHEMA;
    });
    const plainReport = checkGenome(plainV1);
    assert.equal(plainReport.ok, false);
    assert.equal(plainReport.schema, null);
    assert.ok(plainReport.issues.some((i) => i.code === "bad-modules" && /must use "\$schema"/.test(i.message)));
  });

  it("valid siso.modules/2 genome pins screen and block-only modules and returns blocks sorted deterministically", () => {
    const r = checkGenome(v2Agency());
    assert.deepEqual(r.issues, []);
    assert.equal(r.ok, true);
    assert.equal(r.schema, MODULES_SCHEMA_V2);
    assert.equal(r.mode, "twin");
    assert.deepEqual(r.blocks.map((b) => b.id), ["booking", "commerce", "delivery", "finance"]);
    assert.deepEqual(r.blocks[0], {
      id: "booking",
      block: "booking@0.2.0",
      blockId: "booking",
      version: "0.2.0",
      tier: null,
      mode: "twin",
      placement: null,
      capabilities: [],
      touchesMoney: null,
      exitDrillCompliant: null,
    });
    assert.deepEqual(r.blocks[1], {
      id: "commerce",
      block: "commerce@0.1.0",
      blockId: "commerce",
      version: "0.1.0",
      tier: "adapter",
      mode: "twin",
      placement: "client-box-only",
      capabilities: ["catalog.read", "catalog.write", "orders.read"],
      touchesMoney: true,
      exitDrillCompliant: true,
    });
    assert.equal(r.blocks[3]?.blockId, "ledger");
    assert.equal(r.blocks[3]?.version, "0.1.0");
    assert.equal(r.blocks[3]?.mode, "twin");

    // Reordering modules produces identical report.blocks.
    const reversed = editJson(v2Agency(), "modules.json", (m) => {
      const mods = m["modules"];
      if (Array.isArray(mods)) m["modules"] = mods.toReversed();
    });
    assert.deepEqual(checkGenome(reversed).blocks, r.blocks);

    // Flipping top-level mode to live succeeds: screen modules have source, block-only pins do not need one.
    const live = editJson(v2Agency(), "modules.json", (m) => { m["mode"] = "live"; });
    assert.deepEqual(checkGenome(live).issues, []);
    assert.equal(checkGenome(live).mode, "live");
  });

  it("standalone siso.modules/2 modules.json (schema without $) parses cleanly via parseModules", () => {
    const standalone = {
      schema: MODULES_SCHEMA_V2,
      modules: [
        {
          schema: MODULES_SCHEMA_V2,
          id: "support-inbox",
          block: "support-inbox@0.1.0",
          tier: "adapter",
          mode: "twin",
          placement: "client-box-only",
          capabilities: ["support.read", "support.reply"],
          touchesMoney: false,
          exitDrillCompliant: true,
        },
        {
          schema: MODULES_SCHEMA_V2,
          id: "auth-capabilities",
          block: "capability-rbac@0.1.0",
          tier: "native",
          mode: "twin",
          placement: "client-box-or-client-cloud",
          capabilities: ["roles.read", "roles.grant"],
          touchesMoney: false,
          exitDrillCompliant: true,
        },
        {
          schema: MODULES_SCHEMA_V2,
          id: "ledger",
          block: "ledger@0.1.0",
          tier: "native",
          mode: "twin",
          placement: "client-box-only",
          capabilities: ["ledger.read", "ledger.post", "ledger.reconcile"],
          touchesMoney: true,
          exitDrillCompliant: true,
        },
      ],
    };
    const parsed = parseModules(standalone);
    assert.deepEqual(parsed.issues, []);
    assert.equal(parsed.schema, MODULES_SCHEMA_V2);
    assert.equal(parsed.mode, "twin");
    assert.deepEqual(parsed.blocks.map((b) => `${b.id}:${b.blockId}@${b.version}`), [
      "auth-capabilities:capability-rbac@0.1.0",
      "ledger:ledger@0.1.0",
      "support-inbox:support-inbox@0.1.0",
    ]);

    const mixed = parseModules({
      schema: MODULES_SCHEMA_V2,
      modules: [
        { id: "commerce", block: "commerce@0.1.0", mode: "twin" },
        { id: "booking", block: "booking@0.1.0", mode: "live" },
      ],
    });
    assert.deepEqual(mixed.issues, []);
    assert.equal(mixed.mode, null);

    // Passing a block-only modules.json into checkGenome with screens still enforces screen assignment and claims.
    const g = relock({ ...agency(), "modules.json": JSON.stringify(standalone) });
    assert.ok(codes(g).includes("unassigned-screen"));
    assert.ok(codes(g).includes("bad-modules"));
  });

  it("per-module mode overrides enforce live source and twin data requirements", () => {
    const liveNoSource = editJson(v2Agency(), "modules.json", (m) => {
      m["modules"] = [
        { id: "all", screens: ["engagements", "approvals", "ledger", "pulse"], block: "ledger@0.1.0", mode: "live" },
      ];
    });
    assert.deepEqual(codes(liveNoSource), ["live-needs-source"]);

    const { ["data.json"]: _gone, ...noData } = editJson(v2Agency(), "modules.json", (m) => {
      m["mode"] = "live";
      m["modules"] = [
        { id: "all", screens: ["engagements", "approvals", "ledger", "pulse"], source: "/api/all", block: "ledger@0.1.0", mode: "twin" },
      ];
    });
    assert.deepEqual(codes(relock(noData)), ["twin-needs-data"]);
  });

  it("strictly rejects malformed siso.modules/2 block pins with clear error messages", () => {
    const cases: readonly [string, unknown, RegExp][] = [
      ["non-object root", [], /expected an object/],
      ["unknown schema version", { $schema: "siso.modules/3", mode: "twin", modules: [{ id: "a", block: "ledger@0.1.0" }] },
        /must be "siso\.modules\/1" or "siso\.modules\/2"/],
      ["both $schema and schema", { $schema: MODULES_SCHEMA_V2, schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "a", block: "ledger@0.1.0" }] },
        /either \$schema or schema/],
      ["unknown root key", { schema: MODULES_SCHEMA_V2, mode: "twin", storeBlocks: [], modules: [{ id: "a", block: "ledger@0.1.0" }] },
        /unknown key "storeBlocks"/],
      ["missing id", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ block: "ledger@0.1.0" }] }, /module id must be a slug/],
      ["empty id", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "", block: "ledger@0.1.0" }] }, /module id must be a slug/],
      ["duplicate id", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0" }, { id: "ledger",
        block: "commerce@0.1.0" }] }, /duplicate module "ledger"/],
      ["missing block and screens", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "empty" }] }, /screen ids or a block pin/],
      ["empty block string", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "" }] }, /<block-id>@<major>\.<minor>\.<patch>/],
      ["block missing version", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger" }] },
        /<block-id>@<major>\.<minor>\.<patch>/],
      ["block bad semver", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@v0.1" }] },
        /<block-id>@<major>\.<minor>\.<patch>/],
      ["invalid mode", { schema: MODULES_SCHEMA_V2, modules: [{ id: "ledger", block: "ledger@0.1.0", mode: "demo" }] }, /mode must be twin\|live/],
      ["missing both root and module mode", { schema: MODULES_SCHEMA_V2, modules: [{ id: "ledger", block: "ledger@0.1.0" }] }, /mode must be twin\|live/],
      ["invalid tier", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0", tier: "adaptor" }] },
        /tier must be native\|adapter\|strangle/],
      ["invalid placement", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0", placement: "agency-cloud" }] },
        /placement must be/],
      ["invalid entry schema", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ schema: MODULES_SCHEMA, id: "ledger", block: "ledger@0.1.0" }] },
        /must be "siso\.modules\/2"/],
      ["empty capabilities", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0", capabilities: [] }] },
        /non-empty array/],
      ["malformed capability", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0",
        capabilities: ["ledger:read"] }] }, /noun\.verb/],
      ["duplicate capability", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0", capabilities: ["ledger.read",
        "ledger.read"] }] }, /duplicate capability/],
      ["non-boolean touchesMoney", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0", touchesMoney: "yes" }] },
        /touchesMoney must be a boolean/],
      ["non-boolean exitDrillCompliant", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0",
        exitDrillCompliant: 1 }] }, /exitDrillCompliant must be a boolean/],
      ["block metadata without block", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "a", screens: ["ledger"], tier: "native" }], screens: {
        ledger: { claim: "bank-screen", escapeSlotLoc: 0, estimatedRawLoc: 500 } } }, /only allowed when "block" is pinned/],
      ["unknown key on module", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", block: "ledger@0.1.0", version: "0.1.0" }] },
        /unknown key "version"/],
      ["unsafe label", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "ledger", label: "<script>alert(1)</script>", block: "ledger@0.1.0" }] },
        /safe plain text/],
      ["missing top-level screens when module declares screens", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "a", screens: ["ledger"],
        block: "ledger@0.1.0" }] }, /<screenId>/],
      ["empty screens array on block module", { schema: MODULES_SCHEMA_V2, mode: "twin", modules: [{ id: "a", screens: [], block: "ledger@0.1.0" }] },
        /non-empty array of screen ids/],
    ];
    for (const [name, doc, pattern] of cases) {
      const parsed = parseModules(doc);
      assert.ok(parsed.issues.length > 0, `${name} must fail`);
      assert.ok(parsed.issues.every((i) => i.code === "bad-modules"), `${name}: unexpected code ${parsed.issues.map((i) => i.code).join(",")}`);
      assert.ok(parsed.issues.some((i) => pattern.test(i.message)), `${name}: expected ${String(pattern)} in ${parsed.issues.map((i) =>
        i.message).join(" | ")}`);
    }
  });
});
