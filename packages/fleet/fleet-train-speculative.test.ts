// Multiplier #4 tests: Speculative Zero-Worktree Bisecting Landing Train.
import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { materializeOverlayCommit } from "../isolate-exec/index.ts";
import { speculativeMergeTreeTrain } from "./fleet-train.ts";
import { gitRun } from "./worktree-spawn.ts";

const V = (i: number, n: number): string => `export const v${String(i)}=${String(n)};\n`;
const rd = (d: string, i: number): string => readFileSync(join(d, `p/m${String(i)}.ts`), "utf8");
function initRepo(dir: string): string {
  gitRun(["init", "-b", "main"], dir);
  gitRun(["config", "user.name", "s"], dir);
  gitRun(["config", "user.email", "s@localhost.invalid"], dir);
  mkdirSync(join(dir, "p"), { recursive: true });
  for (let i = 0; i < 8; i++) writeFileSync(join(dir, `p/m${String(i)}.ts`), V(i, i));
  writeFileSync(join(dir, "p/old.ts"), "export const o=1;\n");
  gitRun(["add", "-A"], dir);
  gitRun(["commit", "-m", "init"], dir);
  gitRun(["checkout", "--detach", "HEAD"], dir);
  return gitRun(["rev-parse", "refs/heads/main"], dir);
}
const mkC = (r: string, b: string, id: string, rel: string, body: string): string =>
  materializeOverlayCommit(r, b, { id, writes: { [rel]: body } });

test("speculativeMergeTreeTrain: N disjoint commits land in 1 pass", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-ok-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = initRepo(dir);
  const cands = [0, 1, 2, 3].map((i) => ({
    id: `c${String(i)}`,
    commitOid: mkC(dir, base, `c${String(i)}`, `p/m${String(i)}.ts`, V(i, 100 + i)),
  }));
  const r = await speculativeMergeTreeTrain({
    repoRoot: dir,
    candidates: cands,
    verify: async (d) => ({ ok: [0, 1, 2, 3].every((i) => rd(d, i).includes(String(100 + i))) }),
  });
  equal(r.mainBefore, base);
  equal(gitRun(["worktree", "list", "--porcelain"], dir).split("worktree ").length, 2);
  deepEqual(
    [
      r.schema,
      r.ok,
      r.verifyRuns,
      r.materializations,
      r.bisected,
      r.landed,
      r.conflicted,
      gitRun(["rev-parse", "refs/heads/main"], dir),
      gitRun(["show", `${r.winningTreeOid}:p/m3.ts`], dir),
    ],
    [
      "siso.fleet.speculative-train/1",
      true,
      1,
      1,
      false,
      ["c0", "c1", "c2", "c3"],
      [],
      r.mainAfter,
      "export const v3=103;",
    ],
  );
});

test("speculativeMergeTreeTrain: isolates conflict while clean commits + deletes land in 1 pass", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-cf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = initRepo(dir);
  const r = await speculativeMergeTreeTrain({
    repoRoot: dir,
    candidates: [
      { id: "ok0", commitOid: mkC(dir, base, "ok0", "p/m0.ts", V(0, 10)) },
      { id: "cf0", commitOid: mkC(dir, base, "cf0", "p/m0.ts", V(0, 999)) },
      { id: "ok1", commitOid: mkC(dir, base, "ok1", "p/m1.ts", V(1, 20)) },
      { id: "del", writes: { "p/m2.ts": V(2, 30) }, deletes: ["p/old.ts"] },
    ],
    verify: async (d) => ({
      ok:
        rd(d, 0).includes("10") &&
        rd(d, 1).includes("20") &&
        rd(d, 2).includes("30") &&
        !existsSync(join(d, "p/old.ts")),
    }),
  });
  match(r.conflicted[0]?.reason ?? "", /CONFLICT.*p\/m0.ts/);
  equal(gitRun(["log", "-1", "--format=%s", r.mainAfter + "^2"], dir), "t:del");
  deepEqual(
    [r.ok, r.verifyRuns, r.bisected, r.landed, r.conflicted[0]?.id, r.conflicted[0]?.conflictFiles],
    [true, 1, false, ["ok0", "ok1", "del"], "cf0", ["p/m0.ts"]],
  );
});

test("speculativeMergeTreeTrain: O(log N) binary bisection isolates 1 bad commit among 8", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-bs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = initRepo(dir);
  const cands = Array.from({ length: 8 }, (_, i) => ({
    id: `c${String(i)}`,
    commitOid: mkC(dir, base, `c${String(i)}`, `p/m${String(i)}.ts`, i === 5 ? "BROKEN\n" : V(i, 500 + i)),
  }));
  const r = await speculativeMergeTreeTrain({
    repoRoot: dir,
    candidates: cands,
    verify: async (d) => {
      for (let i = 0; i < 8; i++) if (rd(d, i).includes("BROKEN")) return { ok: false, detail: `bad-${String(i)}` };
      return { ok: true };
    },
  });
  deepEqual(
    [
      r.ok,
      r.bisected,
      r.landed,
      r.verifyRejected[0]?.id,
      gitRun(["show", `${r.winningTreeOid}:p/m5.ts`], dir),
      gitRun(["show", `${r.winningTreeOid}:p/m7.ts`], dir),
    ],
    [true, true, ["c0", "c1", "c2", "c3", "c4", "c6", "c7"], "c5", "export const v5=5;", "export const v7=507;"],
  );
  match(r.verifyRejected[0]?.reason ?? "", /bad-5/);
  ok(r.verifyRuns <= 6);
});

test("speculativeMergeTreeTrain: multi-bad, invalid inputs, all-bad, empty, and dry-run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-ed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = initRepo(dir);
  const dry = await speculativeMergeTreeTrain({
    repoRoot: dir,
    updateRef: false,
    candidates: [
      { id: "g0", writes: { "p/m0.ts": V(0, 100) } },
      { id: "b1", writes: { "p/m1.ts": "FAIL\n" } },
      { id: "g2", writes: { "p/m2.ts": V(2, 200) } },
      { id: "b3", writes: { "p/m3.ts": "FAIL\n" } },
      { id: "bad-oid", commitOid: "0".repeat(40) },
      { id: "bad-path", writes: { "../x.ts": "x" } },
      { id: "empty" },
    ],
    verify: async (d) => {
      for (const i of [0, 1, 2, 3]) if (rd(d, i).includes("FAIL")) return { ok: false, detail: `f${String(i)}` };
      return { ok: true };
    },
  });
  deepEqual(
    [
      dry.ok,
      dry.landed,
      dry.verifyRejected.map((x) => x.id),
      dry.conflicted.map((x) => x.id),
      gitRun(["rev-parse", "refs/heads/main"], dir),
    ],
    [true, ["g0", "g2"], ["b1", "b3"], ["bad-oid", "bad-path", "empty"], base],
  );
  const bad = await speculativeMergeTreeTrain({
    repoRoot: dir,
    candidates: [{ id: "x", writes: { "p/m0.ts": "FAIL" } }],
    verify: async () => ({ ok: false }),
  });
  const none = await speculativeMergeTreeTrain({
    repoRoot: dir,
    candidates: [{ id: "e" }],
    verify: async () => ({ ok: true }),
  });
  deepEqual(bad.verifyRejected, [{ id: "x", reason: "VERIFY_FAILED: suite red" }]);
  deepEqual([bad.ok, bad.mainAfter, bad.landed], [false, base, []]);
  deepEqual(none, {
    schema: "siso.fleet.speculative-train/1", ok: false, mainBefore: base, mainAfter: base,
    winningTreeOid: gitRun(["rev-parse", base + "^{tree}"], dir), landed: [],
    conflicted: [{ id: "e", reason: "EMPTY_CANDIDATE", conflictFiles: [] }],
    verifyRejected: [], verifyRuns: 0, materializations: 0, bisected: false,
  });
  equal(dry.conflicted[0]?.reason, "INVALID_COMMIT_OID: " + "0".repeat(40));
  match(dry.conflicted[1]?.reason ?? "", /INVALID_VFS_PATH/);
  deepEqual(dry.verifyRejected.map(x => x.reason), ["VERIFY_FAILED: f1", "VERIFY_FAILED: f3"]);
});

test("a thrown verifier releases its detached tree and leaves the branch intact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "train-throw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = initRepo(dir);
  const before = gitRun(["worktree", "list", "--porcelain"], dir);
  let stage = "";
  await rejects(speculativeMergeTreeTrain({
    repoRoot: dir, candidates: [{ id: "delete-only", deletes: ["p/old.ts"] }],
    verify: async (d) => {
      stage = d;
      equal(existsSync(join(d, "p/old.ts")), false);
      throw new Error("verifier stopped");
    },
  }), /verifier stopped/);
  match(stage, /siso-sp-/);
  equal(existsSync(stage), false);
  equal(gitRun(["worktree", "list", "--porcelain"], dir), before);
  equal(gitRun(["rev-parse", "main"], dir), base);
});
