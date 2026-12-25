// siso-new gives birth to real repos: git, the kit's own checks and the command itself. The rules of a pack: packs.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BirthRefusal, birthClient } from "./birth.ts";
import { validateCostCap } from "./pack-contract.ts";
import { parseJson } from "../../../packages/contract/contract.api.ts";
import { readLock, sync, verify } from "../../../packages/kit/index.ts";
import { PROD_ENTRYPOINTS, SELF_CHECK } from "./day-zero.ts";

const INDUSTRIES = new URL("./industries/", import.meta.url).pathname;
const SISO_NEW = new URL("../../../bin/siso-new.ts", import.meta.url).pathname;
const PACK_IDS = ["cafe-ops", "clinic-ops", "law-firm-ops", "retail-pos-ops", "universal-starter"] as const;
const FIXED_DATE = "2026-01-01T00:00:00Z";

type Json = { [k: string]: unknown };
const rec = (v: unknown): Json => {
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v), "expected an object");
  return { ...v };
};
const tempRoot = (t: { after: (fn: () => void) => void }, prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe("siso-new births (commit #1)", () => {
  const birth = (root: string, client: string, pack: string, extra: { overlay?: unknown; packDir?: string; dailyCapCents?: unknown } = {}) => birthClient({
    client, packDir: extra.packDir ?? join(INDUSTRIES, pack), outDir: join(root, client),
    dailyCapCents: "dailyCapCents" in extra ? extra.dailyCapCents : 500, monthlyCapCents: 10_000, commitDate: FIXED_DATE,
    ...(extra.overlay === undefined ? {} : { overlay: extra.overlay }),
  });
  const refusedAt = (fn: () => unknown, phase: string, re: RegExp): void => {
    assert.throws(fn, (e: unknown) => e instanceof BirthRefusal && e.phase === phase && e.errors.some((m) => re.test(m)));
  };

  test("siso-new CLI stamps all shipped packs with runnable entries and a clean kit at commit #1", async (t) => {
    const root = tempRoot(t, "siso-new-cli-");
    for (const pack of PACK_IDS) {
      const args = [SISO_NEW, `demo-${pack}`, "--pack", pack, "--out-dir", join(root, pack), "--receipt", join(root, `${pack}.receipt.json`)];
      const r = spawnSync(process.execPath, args, {
        encoding: "utf8", env: { ...process.env, TZ: "UTC", SOURCE_DATE_EPOCH: "1767225600" },
      });
      assert.equal(r.status, 0, r.stderr);
      const receipt = rec(JSON.parse(r.stdout));
      assert.equal(receipt["pack"], `${pack}@1.0.0`);
      assert.match(String(receipt["commit"]), /^[0-9a-f]{40}$/);
      assert.deepEqual(rec(JSON.parse(readFileSync(join(root, `${pack}.receipt.json`), "utf8"))), receipt);
      const log = spawnSync("git", ["-C", join(root, pack), "log", "--format=%H %an <%ae> %s"], { encoding: "utf8" });
      assert.equal(log.stdout.trim().split("\n").length, 1, "exactly one commit");
      assert.match(log.stdout, new RegExp(`^${String(receipt["commit"])} siso-birth <birth@example.invalid> birth: demo-${pack} from ${pack}`));
      const files = Array.isArray(receipt["files"]) ? receipt["files"] : [];
      for (const f of ["cost-cap.json", "pack/pack.json", "edg/out/policies.sql", "edg/out/handler.ts", "ui/auth.ts", "ui/client.ts", "ui/sync.ts"]) {
        assert.ok(files.includes(f), f);
      }
      const cap = rec(JSON.parse(readFileSync(join(root, pack, "cost-cap.json"), "utf8")));
      assert.deepEqual(validateCostCap(cap, `demo-${pack}`), []);
      const dir = join(root, pack);
      const map = readFileSync(join(dir, "REPO-MAP.md"), "utf8");
      assert.match(map, /UI Recipes:.*ui\//);
      assert.match(map, /React hooks.*emitUiRecipe.*ui\/react\.ts/);
      assert.equal(receipt["bytes"], files.reduce<number>((n, f) => n + readFileSync(join(dir, String(f))).length, 0));
      const scripts = rec(rec(parseJson(readFileSync(join(dir, "package.json"), "utf8")))["scripts"]);
      assert.equal(scripts["verify"], "node .agents/siso-kit.ts verify .");
      assert.ok(String(scripts["test"]).includes(SELF_CHECK));
      assert.ok(files.includes("kit.lock") && !files.includes(".siso/kit-root.local"));
      assert.equal(files.some((p) => typeof p === "string" && (p.endsWith(".tsx") || p === "ui/hooks.ts")), false);
      const lock = readLock(dir);
      assert.ok(typeof lock !== "string", typeof lock === "string" ? lock : "");
      assert.deepEqual(lock.params.prodEntrypoints, PROD_ENTRYPOINTS);
      const check = await verify(dir);
      assert.equal(check.ok, true, `${pack}: ${JSON.stringify(check.findings)}\n${check.tests.out}`);
      assert.match(check.tests.out, /the handler and UI client load together/);
      rmSync(join(dir, "gates.config.json"));
      const syncReport = sync(dir);
      assert.deepEqual(syncReport.kept, []);
      assert.ok(syncReport.updated.includes("gates.config.json"));
      assert.deepEqual(rec(parseJson(readFileSync(join(dir, "gates.config.json"), "utf8")))["prodEntrypoints"], PROD_ENTRYPOINTS);
      assert.equal(spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }).stdout, "");
      for (const secret of pack === "cafe-ops" ? ["card_token", "payment_ref"] : ["insurer_ref", "clinical_note"]) {
        assert.equal(readFileSync(join(root, pack, "ui/types.ts"), "utf8").includes(secret), false, `${secret} reached the UI`);
      }
    }
  });

  test("commit #1 is reproducible: same pack + inputs -> same tree and commit", (t) => {
    const root = tempRoot(t, "siso-new-det-");
    const a = birth(join(root, "a"), "demo-clinic", "clinic-ops");
    const b = birth(join(root, "b"), "demo-clinic", "clinic-ops");
    assert.equal(a.treeSha256, b.treeSha256);
    assert.equal(a.commit, b.commit);
    assert.ok(a.proofCells.plan > 0 && a.proofCells.artifact > 0);
  });

  test("overlay births merge additively; an escalating overlay is refused and nothing is written", (t) => {
    const root = tempRoot(t, "siso-new-overlay-");
    const ok = birth(root, "demo-overlay", "cafe-ops", {
      overlay: { extends: "cafe-ops@^1.0.0", objects: { order: { fields: { currency: { label: "Currency", type: "text" } } } } },
    });
    assert.ok(ok.files.includes("pack/overlay.json"));
    refusedAt(() => birth(root, "demo-escalate", "cafe-ops", { overlay: { extends: "cafe-ops@^1.0.0", roles: { CAFE_OPS_X: { name: "x", grants: ["*"] } } } }),
      "overlay", /may not change "roles"/);
    const ghost = { extends: "cafe-ops@^1.0.0", objects: { order: { fields: { ghost: { label: "G", type: "text" } } } } };
    refusedAt(() => birth(root, "demo-ghost", "cafe-ops", { overlay: ghost }),
      "preflight", /"order.ghost" is not on entity order/);
    assert.equal(existsSync(join(root, "demo-escalate")), false);
    assert.equal(existsSync(join(root, "demo-ghost")), false);
  });

  test("never overwrites: a non-empty out dir is refused and left untouched; CLI exits 1 / 2", (t) => {
    const root = tempRoot(t, "siso-new-guard-");
    const taken = join(root, "taken");
    mkdirSync(taken);
    writeFileSync(join(taken, "keep.txt"), "mine\n");
    const takenBirth = { client: "taken", packDir: join(INDUSTRIES, "cafe-ops"), outDir: taken, dailyCapCents: 500, monthlyCapCents: 10_000 };
    refusedAt(() => birthClient(takenBirth), "write", /never overwrites/);
    assert.deepEqual(readdirSync(taken), ["keep.txt"]);
    const run = (args: readonly string[]) => spawnSync(process.execPath, [SISO_NEW, ...args], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } });
    const float = run(["demo-x", "--pack", "cafe-ops", "--out-dir", join(root, "x"), "--daily-cap-cents", "1.5"]);
    assert.equal(float.status, 1);
    assert.match(float.stderr, /REFUSED at preflight[\s\S]*dailyCapCents must be a positive integer/);
    assert.equal(existsSync(join(root, "x")), false);
    assert.equal(run(["demo-x"]).status, 2);
    assert.equal(run(["demo-x", "--pack", "../escape"]).status, 2);
    assert.equal(run(["demo-x", "--pack", "no-such-pack", "--out-dir", join(root, "y")]).status, 1);
  });
});
