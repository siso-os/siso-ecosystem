// Universal Day-0 starter: real births into temp dirs (git, EDG read-back, cockpit exit drill, real `t3 policy check` when
// installed, the born repo's own `node --test`, T4-REALITY) plus planted faults on the discovery-intake validator.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parseRoles, renderCockpit, RENDERED_NAMES, runExitDrill } from "../../../packages/think/cockpit/index.ts";
import { parseJson } from "../../../packages/contract/contract.api.ts";
import { checkSpec, compile, parseSpecText, verifyEmitted } from "../../../packages/edg/index.ts";
import { runClientRealityChecks } from "../../../packages/kit/kit.ts";
import { loadCatalog, validateBlock } from "../store/index.ts";
import { AA_TEXT, contrastRatio, emitDnaCss, OPS_DNA, validateDna } from "../../../packages/ui-recipes/index.ts";
import { BirthRefusal, birthClient } from "./birth.ts";
import { PROD_ENTRYPOINTS, SELF_CHECK, STARTER_MODULES } from "./day-zero.ts";
import { DISCOVERY_INTAKE_SCHEMA, HARVESTER_KINDS, validateDiscoveryIntake } from "./discovery-intake.ts";
import { crossCheckPackGraph } from "./pack-graph.ts";
import { scanLeaks, validatePack } from "./pack-contract.ts";

type Json = { [k: string]: unknown };
const rec = (v: unknown): Json => {
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v), "expected an object");
  return { ...v };
};
const arr = (v: unknown): readonly unknown[] => {
  assert.ok(Array.isArray(v), "expected an array");
  return v;
};

const INDUSTRIES = new URL("./industries/", import.meta.url).pathname;
const PACK_DIR = join(INDUSTRIES, "universal-starter");
const SISO_NEW = new URL("../../../bin/siso-new.ts", import.meta.url).pathname;
const CATALOG_PATH = new URL("../../../corpus/store/starter-25-blocks.json", import.meta.url).pathname;
const CATALOG = loadCatalog(CATALOG_PATH);
const KNOWN_BLOCKS = new Set(CATALOG.blocks.map((b) => b.id));
const FIXED_DATE = "2026-01-01T00:00:00Z";
const T3_ON_PATH = spawnSync("which", ["t3"], { encoding: "utf8" }).status === 0;
const HALF_CENT = ((): number => {
  const v = Reflect.get(rec(parseJson(readFileSync(new URL("./fixtures/negative-money.json", import.meta.url), "utf8"))), "halfCent");
  assert.equal(typeof v, "number");
  return Number(v);
})();

const readText = (dir: string, rel: string): string => readFileSync(join(dir, rel), "utf8");
const readRec = (dir: string, rel: string): Json => rec(JSON.parse(readText(dir, rel)));
const loadIntake = (): Json => readRec(PACK_DIR, "discovery-intake.json");
const tempRoot = (t: { after: (fn: () => void) => void }, prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const birth = (root: string, client: string, packDir: string, storeCatalog?: string) => birthClient({
  client, packDir, outDir: join(root, client), dailyCapCents: 500, monthlyCapCents: 10_000, commitDate: FIXED_DATE,
  ...(storeCatalog === undefined ? {} : { storeCatalog }),
});

/** A deep copy of the universal intake with one value at `path` replaced (or removed when `value` is undefined). */
function planted(path: readonly string[], value: unknown): Json {
  const root = loadIntake();
  let node = root;
  for (const k of path.slice(0, -1)) {
    const next = rec(node[k]);
    node[k] = next;
    node = next;
  }
  const last = path.at(-1) ?? "";
  if (value === undefined) Reflect.deleteProperty(node, last);
  else node[last] = value;
  return root;
}

describe("universal-starter pack (Layer 2 Day-0 kit)", () => {
  test("pack + demo + EDG graph pass validatePack, crossCheckPackGraph, checkSpec, compile and verifyEmitted", () => {
    const pack = readRec(PACK_DIR, "pack.json");
    const specText = readText(PACK_DIR, "edg.json");
    assert.deepEqual(validatePack(pack, readRec(PACK_DIR, "demo.json")), []);
    assert.deepEqual(crossCheckPackGraph(pack, parseSpecText(specText)), []);
    assert.equal(checkSpec(specText).ok, true);
    const compiled = compile(specText);
    const proof = verifyEmitted(specText, {
      schemaSql: compiled.files.get("schema.sql") ?? "", policySql: compiled.files.get("policies.sql") ?? "",
      handlerSource: compiled.files.get("handler.ts") ?? "",
    });
    assert.equal(proof.ok, true, JSON.stringify(proof.violations));
    for (const f of ["pack.json", "demo.json", "edg.json", "discovery-intake.json"]) assert.deepEqual(scanLeaks(readText(PACK_DIR, f), f), []);
  });

  test("graph covers the 4 universal entities: masked pii contacts, stateful work, integer invoices, sha256 documents", () => {
    const graph = parseSpecText(readText(PACK_DIR, "edg.json"));
    const entity = (name: string) => {
      const e = graph.entities.find((x) => x.entity === name);
      assert.ok(e !== undefined, `missing entity ${name}`);
      return e;
    };
    assert.deepEqual(graph.entities.map((e) => e.entity).toSorted(), ["contacts", "documents", "invoices", "work_items"]);
    assert.equal(graph.entities.flatMap((e) => e.fields).some((f) => f.type === "float"), false, "no float column anywhere");
    const tag = (e: string, f: string): string => entity(e).fields.find((x) => x.name === f)?.tag ?? "absent";
    for (const f of ["email", "phone", "postal_address"]) assert.equal(tag("contacts", f), "pii", `contacts.${f}`);
    assert.equal(tag("contacts", "tax_ref"), "secret");
    assert.deepEqual(entity("work_items").fields.find((f) => f.name === "status")?.values, ["open", "in_progress", "blocked", "done", "cancelled"]);
    const total = entity("invoices").fields.find((f) => f.name === "total_minor");
    assert.equal(total?.tag, "minor_money");
    assert.equal(total?.type, "bigint");
    assert.ok(entity("invoices").fields.some((f) => f.name === "currency"));
    const sha = entity("documents").fields.find((f) => f.name === "sha256");
    assert.equal(sha?.min, 64);
    assert.equal(sha?.max, 64);
    assert.equal(tag("documents", "storage_uri"), "internal");
    const owner = graph.tiers.find((t) => t.name === "owner");
    assert.equal(owner?.privileged, true, "only the owner tier unmasks pii");
    assert.equal(graph.tiers.filter((t) => t.privileged).length, 1);
  });

  test("a bill is written once: its number is taken for good, and nobody may change its amount or delete it", () => {
    const { schemaSql, policySql } = compile(readText(PACK_DIR, "edg.json")).sql;
    assert.match(schemaSql, /CONSTRAINT invoices_number_key UNIQUE \(org_id, number\)/);
    const granted = [...policySql.matchAll(/^GRANT (UPDATE|DELETE)(?: \((.*)\))? ON biz\.invoices TO \w+_(\w+);$/gm)].map((m) => m.slice(1, 4));
    assert.deepEqual(granted, [["UPDATE", "status", "owner"], ["UPDATE", "status", "approver"]]);
  });

  test("money that was posted, billed, paid or issued cannot change in any starting app", () => {
    const loose = (id: string, change = (s: string): string => s): string[] =>
      crossCheckPackGraph(readRec(join(INDUSTRIES, id), "pack.json"), parseSpecText(change(readText(join(INDUSTRIES, id), "edg.json"))));
    for (const id of ["universal-starter", "law-firm-ops", "retail-pos-ops", "cafe-ops", "clinic-ops"]) assert.deepEqual(loose(id), [], id);
    assert.deepEqual(loose("law-firm-ops", (s) => s.replace("minor_money required once", "minor_money required")),
      ["trust.amount_minor can still change when the record is posted: mark it once, or make posted a final status, and correct it with a new record"]);
    assert.deepEqual(loose("universal-starter", (s) => s.replace("minor_money once", "minor_money")),
      ["invoices.tax_minor can still change when the record is issued: mark it once, or make issued a final status, and correct it with a new record"]);
    const hours = loose("law-firm-ops", (s) => s.replace("final=billed|written_off", "final=written_off"));
    assert.deepEqual(hours.map((x) => x.split(" can ")[0]), ["time_entry.rate_minor", "time_entry.amount_minor"], "billed, and still open");
    const total = '"total_minor":    "bigint minor_money required';
    assert.deepEqual(loose("retail-pos-ops", (s) => s.replace(`${total} once`, total)),
      ["sale.total_minor can still change when the record is paid: mark it once, or make paid a final status, and correct it with a new record"]);
  });

  test("universal discovery intake is valid against the real store catalog", () => {
    const intake = loadIntake();
    assert.equal(intake["schema"], DISCOVERY_INTAKE_SCHEMA);
    assert.deepEqual(validateDiscoveryIntake(intake, { knownBlocks: KNOWN_BLOCKS }), []);
    assert.deepEqual(Object.keys(rec(rec(intake["rewriteHarvesterContract"])["kinds"])), [...HARVESTER_KINDS]);
  });
});

describe("birth: every client gets the Day-0 kit at commit #1", () => {
  test("a fresh universal-starter birth verifies: EDG read-back, modules/2, cockpit drill, DNA, gates, intake, self-check", (t) => {
    const root = tempRoot(t, "siso-us-birth-");
    const receipt = birth(root, "demo-biz", PACK_DIR);
    const dir = join(root, "demo-biz");
    assert.equal(receipt.pack, "universal-starter@1.0.0");
    const log = spawnSync("git", ["-C", dir, "log", "--format=%H"], { encoding: "utf8" });
    assert.deepEqual(log.stdout.trim().split("\n"), [receipt.commit], "exactly one commit");
    assert.equal(spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }).stdout, "");

    const specText = readText(dir, "edg/graph.edg.json");
    const proof = verifyEmitted(specText, {
      schemaSql: readText(dir, "edg/out/schema.sql"), policySql: readText(dir, "edg/out/policies.sql"), handlerSource: readText(dir, "edg/out/handler.ts"),
    });
    assert.equal(proof.ok, true, JSON.stringify(proof.violations));
    for (const secret of ["tax_ref", "payment_ref"]) assert.equal(readText(dir, "ui/types.ts").includes(secret), false, `${secret} reached the UI`);

    const mods = readRec(dir, "modules.json");
    assert.equal(mods["schema"], "siso.modules/2");
    const pins = arr(mods["modules"]).map(rec);
    assert.deepEqual(pins.map((m) => m["id"]), STARTER_MODULES.map(([id]) => id));
    assert.deepEqual(pins.map((m) => m["id"]), ["ledger", "auth-capabilities", "audit-trail", "support-inbox", "approvals"]);
    const rules = readText(import.meta.dirname, "../../../packages/app/approvals/approvals.pg.sql");
    assert.equal(readText(dir, "db/approvals.sql"), rules, "the rules themselves, not a copy of the idea");
    for (const [i, m] of pins.entries()) {
      const blockId = STARTER_MODULES[i]?.[1] ?? "";
      const block = CATALOG.blocks.find((b) => b.id === blockId);
      assert.ok(block !== undefined, blockId);
      assert.deepEqual(validateBlock(block), []);
      assert.equal(m["schema"], "siso.modules/2");
      assert.equal(m["mode"], "twin");
      assert.equal(m["block"], `${block.id}@${block.version}`);
      assert.equal(m["exitDrillCompliant"], true);
      if (block.residency.holdsPersonalData) assert.equal(m["placement"], "client-box-only", `${blockId} holds personal data`);
    }
    assert.deepEqual(scanLeaks(readText(dir, "modules.json"), "modules.json"), [], "zero agency paths in modules.json");

    const rolesText = readText(dir, "cockpit/roles.json");
    const roles = parseRoles(rolesText);
    assert.ok(roles.ok, roles.ok ? "" : roles.errors.join("; "));
    const rendered: Record<string, string> = {};
    for (const name of RENDERED_NAMES) rendered[name] = readText(dir, `cockpit/${name}`);
    assert.deepEqual(rendered, renderCockpit(roles.roles), "committed cockpit files are exactly what roles.json renders");
    const drill = runExitDrill(rendered, rolesText);
    assert.equal(drill.pass, true, drill.failures.join("\n"));
    assert.equal(drill.sisoRuntimeDeps, 0);
    if (T3_ON_PATH) {
      const chk = spawnSync("t3", ["policy", "check", join(dir, "cockpit/t3-policy.json")], { encoding: "utf8" });
      assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`);
      assert.match(chk.stdout, /Managed by demo-biz/);
    }

    const css = readText(dir, "ui/design-dna.css");
    assert.equal(css, emitDnaCss(OPS_DNA));
    assert.equal(validateDna(OPS_DNA).ok, true);
    for (const mode of ["light", "dark"] as const) {
      assert.ok(contrastRatio(OPS_DNA.colors[mode].fg, OPS_DNA.colors[mode].bg) >= AA_TEXT, `${mode} fg/bg is WCAG AA`);
    }
    for (const token of ["--ui-bg:", "--ui-fg:", "--ui-accent:", "--ui-ring:", "--ui-tap-min: 44px;", "prefers-reduced-motion", "prefers-color-scheme: dark"]) {
      assert.ok(css.includes(token), token);
    }

    const gates = readRec(dir, "gates.config.json");
    assert.deepEqual(gates["prodEntrypoints"], [...PROD_ENTRYPOINTS]);
    for (const p of PROD_ENTRYPOINTS) assert.ok(receipt.files.includes(p) && existsSync(join(dir, p)), p);
    assert.deepEqual(runClientRealityChecks(dir, { today: "2026-12-10" }), [], "T4-REALITY + wire-reachability are green on commit #1");

    assert.deepEqual(validateDiscoveryIntake(readRec(dir, "DISCOVERY-INTAKE.json"), { knownBlocks: KNOWN_BLOCKS }), []);
    assert.deepEqual(readRec(dir, "DISCOVERY-INTAKE.json"), loadIntake());

    const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT"));
    const self = spawnSync(process.execPath, ["--test", "--test-reporter=tap", SELF_CHECK], { cwd: dir, encoding: "utf8", env: { ...childEnv, TZ: "UTC" } });
    assert.equal(self.status, 0, `${self.stdout}\n${self.stderr}`);
    assert.match(self.stdout, /# pass 4/);
    assert.match(self.stdout, /# fail 0/);
  });

  test("siso-new CLI births universal-starter; cafe-ops inherits the default intake and the same Day-0 kit", (t) => {
    const root = tempRoot(t, "siso-us-cli-");
    const r = spawnSync(process.execPath, [SISO_NEW, "demo-start", "--pack", "universal-starter", "--out-dir", join(root, "start")], {
      encoding: "utf8", env: { ...process.env, TZ: "UTC", SOURCE_DATE_EPOCH: "1767225600" },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(rec(JSON.parse(r.stdout))["pack"], "universal-starter@1.0.0");
    const cafe = birth(root, "demo-cafe", join(INDUSTRIES, "cafe-ops"));
    for (const f of ["modules.json", "cockpit/roles.json", "cockpit/t3-policy.json", "gates.config.json", "DISCOVERY-INTAKE.json", "ui/design-dna.css"]) {
      assert.ok(cafe.files.includes(f), f);
    }
    assert.deepEqual(readRec(join(root, "demo-cafe"), "DISCOVERY-INTAKE.json"), loadIntake());
    const again = birth(join(root, "again"), "demo-cafe", join(INDUSTRIES, "cafe-ops"));
    assert.equal(again.treeSha256, cafe.treeSha256, "Day-0 kit is deterministic");
    assert.equal(again.commit, cafe.commit);
  });

  test("planted faults refuse the birth and leave nothing behind", (t) => {
    const root = tempRoot(t, "siso-us-kill-");
    const refusedAt = (fn: () => unknown, phase: string, re: RegExp): void => {
      assert.throws(fn, (e: unknown) => e instanceof BirthRefusal && e.phase === phase && e.errors.some((m) => re.test(m)));
    };
    const offBox = join(root, "planted-off-box");
    cpSync(PACK_DIR, offBox, { recursive: true });
    const intake = readText(offBox, "discovery-intake.json");
    assert.ok(intake.includes('"placement": "client-box-only"'), "fixture drift");
    writeFileSync(join(offBox, "discovery-intake.json"), intake.replace('"placement": "client-box-only"', '"placement": "agency-cloud"'));
    refusedAt(() => birth(root, "kill-off-box", offBox), "preflight", /discovery-intake\.json: .*off the client box/);
    refusedAt(() => birth(root, "kill-catalog", PACK_DIR, join(root, "no-such-catalog.json")), "preflight", /store catalog/);
    refusedAt(() => birth(root, "siso-branded", PACK_DIR), "compile", /cockpit\/roles\.json: .*white-label|agency/);
    for (const c of ["kill-off-box", "kill-catalog", "siso-branded"]) assert.equal(existsSync(join(root, c)), false, `${c} left a half-born repo`);
  });
});

/** The intake must be refused with an error matching `re`. */
function refused(raw: unknown, re: RegExp): void {
  const errs = validateDiscoveryIntake(raw, { knownBlocks: KNOWN_BLOCKS });
  assert.ok(errs.some((e) => re.test(e)), `expected ${re} in:\n  ${errs.join("\n  ")}`);
}

describe("validateDiscoveryIntake planted faults (fail closed)", () => {

  test("missing or non-shortening CCC wedge is refused", () => {
    refused(planted(["exoWedgeQuestions", "cccWedge"], undefined), /cccWedge is missing/);
    refused(planted(["exoWedgeQuestions", "cccWedge", "target", "cccDays"], 45), /must beat baseline/);
    refused(planted(["exoWedgeQuestions", "cccWedge", "baseline", "dsoDays"], 31), /must equal dso \+ dio - dpo/);
    refused(planted(["exoWedgeQuestions", "mtp"], []), /MTP.*needs >= 1 question/);
    refused(planted(["exoWedgeQuestions", "tenXLeverage"], [{ id: "x", attribute: "vibes", ask: "anything at all" }]), /10x leverage/);
  });

  test("float money anywhere is refused", () => {
    refused(planted(["exoWedgeQuestions", "cccWedge", "averageTicketMinor"], HALF_CENT), /averageTicketMinor = .*float money rejected/);
    refused(planted(["exoWedgeQuestions", "cccWedge", "monthlyRevenueMinor"], "1200"), /monthlyRevenueMinor.*float money rejected/);
    refused(planted(["storeBlockPicker"], [{ need: "x", block: "ledger", command: "siso store hire ledger --mode twin", budget_minor: HALF_CENT }]),
      /budget_minor.*float money rejected/);
  });

  test("personal data off the client box is refused", () => {
    refused(planted(["residencyAndComplianceGate", "placement"], "client-box-or-client-cloud"), /off the client box/);
    refused(planted(["residencyAndComplianceGate", "holdsPersonalData"], "yes"), /holdsPersonalData must be true or false/);
    refused(planted(["residencyAndComplianceGate", "piiEntities"], []), /piiEntities must name/);
    const noPersonalData = planted(["residencyAndComplianceGate", "holdsPersonalData"], false);
    assert.deepEqual(validateDiscoveryIntake(noPersonalData), [], "holdsPersonalData false: placement is not constrained");
  });

  test("empty or partial harvester capability kinds are refused", () => {
    refused(planted(["rewriteHarvesterContract", "kinds"], {}), /kinds is empty/);
    refused(planted(["rewriteHarvesterContract", "kinds", "webhooks"], undefined), /kinds\.webhooks is missing/);
    refused(planted(["rewriteHarvesterContract", "kinds", "cli", "floor"], 0), /kinds\.cli\.floor must be an integer >= 1/);
    refused(planted(["rewriteHarvesterContract", "gate"], "some/other/gate.ts"), /packages\/rewrite-gates/);
  });

  test("store picker, brief rules, schema and leaks fail closed", () => {
    refused(planted(["storeBlockPicker"], []), /at least one business need/);
    const ghost = [{ need: "x", block: "ghost-block", command: "siso store hire ghost-block --mode twin" }];
    refused(planted(["storeBlockPicker"], ghost), /not a block in the store catalog/);
    refused(planted(["storeBlockPicker"], [{ need: "x", block: "ledger", command: "siso store hire ledger --mode live" }]), /twin first/);
    refused(planted(["dispatchBriefRules", "singleDeliverable"], false), /singleDeliverable must be true/);
    refused(planted(["dispatchBriefRules", "machineCheckableOracle"], false), /machineCheckableOracle/);
    refused(planted(["dispatchBriefRules", "readBackRequired"], false), /readBackRequired/);
    refused(planted(["dispatchBriefRules", "bannedStallWords"], []), /bannedStallWords/);
    refused(planted(["schema"], "siso.discovery-intake/0"), /schema must be/);
    refused(planted(["timeboxMinutes"], 90), /timeboxMinutes/);
    refused(planted(["title"], ["owner", "realshop.co.uk"].join("@")), /non-example email/);
    refused(null, /must be a JSON object/);
  });
});
