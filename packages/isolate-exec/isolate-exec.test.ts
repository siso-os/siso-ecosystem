// Unit + live tests for packages/isolate-exec (direct imports for siso-diff-mutants --direct).
import { deepEqual, equal, match, ok, rejects, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseJson } from "../contract/contract.api.ts";
import { main as cli } from "./bin/siso-isolate-exec.ts";
import { createBaseSnapshot, normalizeVfsPath, ShellDropResidencyManager } from "./ephemeral-vfs.ts";
import * as pkg from "./index.ts";
import {
  DEFAULT_MONTY_MEMORY_BYTES,
  DEFAULT_MONTY_TIMEOUT_MS,
  inspectPythonDenyPolicy,
  probeMonty,
  runMonty,
} from "./monty-runner.ts";
import {
  classifyMutantPurity,
  DEFAULT_PURE_MUTANT_TIMEOUT_MS,
  runPureMutantBatch,
  synthesizeCanaryMutant,
} from "./pure-mutant-tier.ts";
import {
  foldCommitsWithBisection,
  loadBaseSnapshotFromGit,
  materializeOverlayCommit,
  mergeTreeTwoWay,
  runSpeculativeTournament,
} from "./tournament.ts";
import {
  buildWorkerdCapnpConfig,
  buildWorkerdHarnessScript,
  DEFAULT_POOL_SIZE,
  DEFAULT_WORKERD_TIMEOUT_MS,
  parseWorkerdOutput,
  probeWorkerd,
  resolveWorkerdBinary,
  runWorkerdBatch,
  stablePoolSlot,
  WORKERD_COMPAT_DATE,
} from "./workerd-runner.ts";

const J = (s: string): Record<string, unknown> => parseJson(s) as Record<string, unknown>;
const g = (d: string, a: readonly string[]): string => {
  const r = spawnSync("git", [...a], {
    cwd: d,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
};
const initGit = (d: string): void => {
  g(d, ["init", "-b", "main"]);
  g(d, ["config", "user.name", "s"]);
  g(d, ["config", "user.email", "s@localhost.invalid"]);
  mkdirSync(join(d, "src"), { recursive: true });
  for (const [f, c] of [
    ["a", "a=1"],
    ["b", "b=2"],
    ["c", "c=3"],
    ["old", "o=1"],
  ] as const)
    writeFileSync(join(d, `src/${f}.ts`), `export const ${c};\n`);
  g(d, ["add", "-A"]);
  g(d, ["commit", "-m", "init"]);
};
const mk = (d: string, n: string, b: string, m = 0o755): string => {
  const p = join(d, n);
  writeFileSync(p, b);
  chmodSync(p, m);
  return p;
};

test("index exports", () => {
  deepEqual(
    [
      pkg.WORKERD_COMPAT_DATE,
      pkg.DEFAULT_POOL_SIZE,
      pkg.DEFAULT_WORKERD_TIMEOUT_MS,
      pkg.DEFAULT_MONTY_MEMORY_BYTES,
      pkg.DEFAULT_MONTY_TIMEOUT_MS,
      pkg.DEFAULT_PURE_MUTANT_TIMEOUT_MS,
    ],
    [
      WORKERD_COMPAT_DATE,
      DEFAULT_POOL_SIZE,
      DEFAULT_WORKERD_TIMEOUT_MS,
      DEFAULT_MONTY_MEMORY_BYTES,
      DEFAULT_MONTY_TIMEOUT_MS,
      DEFAULT_PURE_MUTANT_TIMEOUT_MS,
    ],
  );
  for (const f of [
    pkg.runWorkerdBatch,
    pkg.runMonty,
    pkg.ShellDropResidencyManager,
    pkg.runSpeculativeTournament,
    pkg.runPureMutantBatch,
  ]) {
    equal(typeof f, "function");
  }
});

test("workerd-runner unit & stub", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "swr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = stablePoolSlot("alpha", 8);
  deepEqual(s, stablePoolSlot("alpha", 8));
  equal(s.workerId, `siso-pool-${String(s.slot)}`);
  equal(stablePoolSlot("x", 0).slot, 0);
  ok(stablePoolSlot("x", Number.NaN).workerId.startsWith("siso-pool-"));
  ok(new Set(Array.from({ length: 40 }, (_, i) => stablePoolSlot(`k${String(i)}`, 4).workerId)).size <= 4);

  const cfg = (o: Partial<Parameters<typeof buildWorkerdCapnpConfig>[0]>) =>
    buildWorkerdCapnpConfig({ serviceName: "iso", loaderId: "l1", runnerFilename: "r.mjs", ...o });
  match(cfg({}), /id = "l1"/);
  for (const [k, v] of [
    ["serviceName", "a;b"],
    ["loaderId", 'a"b'],
    ["runnerFilename", "../r.mjs"],
    ["compatibilityDate", "x"],
  ] as const) {
    throws(() => cfg({ [k]: v }), /INVALID/);
  }

  match(
    buildWorkerdHarnessScript([{ id: "t1", code: "export default {}", payload: { x: 1 }, poolKey: "p" }], {
      poolSize: 4,
      compatibilityDate: WORKERD_COMPAT_DATE,
      reuseMode: "pooled",
    }),
    /globalOutbound:null/,
  );
  for (const b of ["none", "SISO_WORKERD_JSON:{bad", "SISO_WORKERD_JSON:{}"]) deepEqual(parseWorkerdOutput(b), []);
  const r1 =
    '{"id":"a","ok":true,"poolWorkerId":"siso-pool-1","status":200,"data":{"v":7},"networkBlocked":false,"durationMs":3}';
  const r2 =
    '{"id":"b","ok":false,"poolWorkerId":"siso-pool-2","status":0,"data":null,"error":"no","networkBlocked":true,"durationMs":2}';
  const ps = parseWorkerdOutput(`SISO_WORKERD_JSON:[${r1},${r2},"skip"]`);
  deepEqual([ps.length, ps[0]?.data, ps[1]?.networkBlocked, ps[1]?.error], [2, { v: 7 }, true, "no"]);

  const noP = { PATH: "" };
  deepEqual(
    [
      runWorkerdBatch([], { env: noP }).ok,
      runWorkerdBatch([{ id: "x", code: "" }], { env: noP }).ok,
      resolveWorkerdBinary(noP),
      probeWorkerd(undefined, noP).available,
      resolveWorkerdBinary({ SISO_WORKERD_BIN: mk(dir, "nx", "#!/bin/sh\n", 0o644), PATH: "" }),
      probeWorkerd(mk(dir, "bad", "#!/bin/sh\necho err >&2\nexit 1\n")).available,
    ],
    [true, false, null, false, null, false],
  );
  const okJ =
    '[{"id":"k1","ok":true,"poolWorkerId":"siso-pool-0","status":200,"data":{"sum":15},"networkBlocked":false,"durationMs":1}]';
  const stub = mk(
    dir,
    "workerd",
    `#!/bin/sh\n[ "$1" = "--version" ] && echo "workerd stub" && exit 0\necho 'SISO_WORKERD_JSON:${okJ}'\n`,
  );
  deepEqual(
    [resolveWorkerdBinary({ SISO_WORKERD_BIN: stub, PATH: "" }), probeWorkerd(undefined, { PATH: dir }).version],
    [stub, "workerd stub"],
  );
  const sr = runWorkerdBatch([{ id: "k1", code: "export default {}" }], { binaryPath: stub });
  deepEqual([sr.ok, sr.uniquePoolIds], [true, ["siso-pool-0"]]);
  equal(
    runWorkerdBatch([{ id: "s", code: "" }], { binaryPath: mk(dir, "sl", "#!/bin/sh\nsleep 2\n"), timeoutMs: 250 })
      .timedOut,
    true,
  );
});

test("workerd LIVE + globalOutbound: null", () => {
  const p = probeWorkerd();
  if (p.available && p.binaryPath !== null) {
    const sum =
      "export default{async fetch(r){const b=await r.json();let s=0;for(let i=1;i<=b.n;i++)s+=i;return Response.json({sum:s});}};";
    const esc =
      'export default{async fetch(){const r=await fetch("https://example.com/");return new Response(await r.text());}};';
    const res = runWorkerdBatch(
      [10, 20, 50].map((n) => ({ id: `s${String(n)}`, code: sum, payload: { n }, poolKey: "sum" })),
      { binaryPath: p.binaryPath, poolSize: 4, reuseMode: "pooled" },
    );
    equal(res.ok, true, res.stderr);
    equal(res.uniquePoolIds.length, 1);
    deepEqual(
      res.results.map((r) => r.data),
      [{ sum: 55 }, { sum: 210 }, { sum: 1275 }],
    );
    const blk = runWorkerdBatch([{ id: "e", code: esc, poolKey: "e" }], { binaryPath: p.binaryPath, poolSize: 4 });
    deepEqual([blk.ok, blk.results[0]?.networkBlocked], [false, true]);
  } else equal(p.available, false);
});

test("monty deny policy, adapters & live", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  deepEqual(inspectPythonDenyPolicy("sum(i*i for i in range(10)) # open os"), []);
  deepEqual(
    inspectPythonDenyPolicy('import os\nopen("/x")').map((v) => v.rule),
    ["deny/fs", "deny/env"],
  );
  deepEqual(
    inspectPythonDenyPolicy("import subprocess, socket").map((v) => v.rule),
    ["deny/exec", "deny/net"],
  );

  const runM = (code: string, env: NodeJS.ProcessEnv, skip = false) =>
    runMonty({ code }, { env, ...(skip ? { skipStaticPolicy: true } : {}) });
  const B = (p: string) => ({ SISO_MONTY_BIN: p }),
    M = (p: string) => ({ SISO_MONTY_MODULE: p });
  equal((await runM('open("/etc/passwd")', {})).violations[0]?.rule, "deny/fs");
  deepEqual(
    [
      probeMonty({}).available,
      (await runM("1+1", {})).ok,
      probeMonty(M(join(dir, "no"))).available,
      probeMonty(B(join(dir, "no"))).available,
    ],
    [false, false, false, false],
  );

  const okB = mk(dir, "ok", '#!/bin/sh\necho \'{"ok":true,"value":42}\'\n');
  const er = mk(dir, "er", '#!/bin/sh\necho \'{"ok":false,"error":"PermissionError: no"}\'\nexit 1\n');
  const bd = mk(dir, "bd", '#!/bin/sh\necho "ModuleNotFoundError: os" >&2\nexit 1\n');
  deepEqual(
    [
      (await runMonty({ code: "40+2", inputs: { x: 2 } }, { env: B(okB) })).value,
      (await runM('open("/x")', B(er), true)).violations[0]?.rule,
      (await runM("1+1", B(bd))).violations[0]?.rule,
      (await runMonty({ code: "1+1", limits: { timeoutMs: 80 } }, { env: B(mk(dir, "sl", "#!/bin/sh\nsleep 2\n")) }))
        .error,
    ],
    [42, "runtime/deny-fs", "runtime/deny-import", "MONTY_TIMEOUT"],
  );
  match((await runM("1+1", B(mk(dir, "ar", '#!/bin/sh\necho "[1]"\n')))).error ?? "", /INVALID/);

  const fp = join(dir, "fm");
  mkdirSync(join(fp, "dist"), { recursive: true });
  writeFileSync(
    join(fp, "dist", "node.js"),
    "export const Monty={async create(){return{async checkout(){return{async feedRun(c,o){" +
      'if(c.includes("open("))throw new Error("PermissionError: no");if(c.includes("oom"))throw new Error("MemoryError: cap");' +
      "return (o?.inputs?.n??0)*2;},async close(){}};},async close(){}};}};",
  );
  deepEqual(
    [
      probeMonty(M(fp)).mode,
      (await runMonty({ code: "n*2", inputs: { n: 21 } }, { env: M(fp) })).value,
      (await runM('open("/x")', M(fp), true)).violations[0]?.rule,
      (await runM("oom", M(fp))).violations[0]?.rule,
    ],
    ["module", 42, "runtime/deny-fs", "runtime/resource-limit"],
  );
  match((await runM("1+1", M(mk(dir, "b.mjs", "export const x=1;\n", 0o644)))).error ?? "", /INVALID/);

  const live = probeMonty();
  if (live.available && live.mode === "module") {
    equal((await runMonty({ code: "sum(i*i for i in range(n))", inputs: { n: 10 } })).value, 285);
    equal(
      (await runMonty({ code: 'open("/etc/passwd").read()' }, { skipStaticPolicy: true })).violations[0]?.rule,
      "runtime/deny-fs",
    );
  } else equal(live.mode === "module", false);
});

test("ephemeral-vfs 1,000-agent CoW & shell-drop", async () => {
  equal(normalizeVfsPath("  ./src\\a.ts"), "src/a.ts");
  for (const b of ["", "/etc/passwd", "../a", "a/../b", "a/./b", "a\0b"])
    throws(() => normalizeVfsPath(b), /INVALID_VFS_PATH/);
  const base: Record<string, string> = {};
  for (let i = 0; i < 20; i++) base[`src/m${String(i)}.ts`] = `export const M${String(i)}="${"x".repeat(400)}";\n`;
  const mgr = new ShellDropResidencyManager(createBaseSnapshot(base));
  throws(() => mgr.spawnAgent("  "), /INVALID/);
  for (let i = 0; i < 1_000; i++)
    mgr.spawnAgent(`a-${String(i)}`, { writes: { "src/t.ts": `export const T=${String(i)};\n` } });
  throws(() => mgr.spawnAgent("a-0"), /DUPLICATE/);

  let during = 0,
    stale: { readFile: (p: string) => string | null } | null = null;
  await mgr.withEphemeralView("a-0", (v) => {
    stale = v;
    during = mgr.stats().activeResidentViews;
    equal(v.readFile("src/t.ts"), "export const T=0;\n");
    v.writeFile("src/m0.ts", 'export const M0="p0";\n');
    deepEqual([v.deleteFile("src/m1.ts"), v.deleteFile("src/m1.ts"), v.exists("src/m1.ts")], [true, false, false]);
    deepEqual([v.grep("p0", "src").length, v.grep("").length, v.listFiles("src/m0").length], [1, 0, 1]);
    const o = v.readFile("src/m2.ts") ?? "";
    v.writeFile("src/m2.ts", "t");
    v.writeFile("src/m2.ts", o);
    equal(v.snapshotDiff().writes["src/m2.ts"], undefined);
  });
  deepEqual([during, mgr.stats().activeResidentViews], [1, 0]);
  throws(() => stale?.readFile("src/m0.ts"), /RELEASED/);
  await mgr.withEphemeralView("a-1", (v) =>
    deepEqual([v.exists("src/m1.ts"), v.readFile("src/t.ts")], [true, "export const T=1;\n"]),
  );
  mgr.forkAgent("a-0", "a-0-f");
  throws(() => mgr.forkAgent("a-0", "a-0-f"), /DUPLICATE/);
  throws(() => mgr.forkAgent("a-0", ""), /INVALID/);
  throws(() => mgr.diffOf("missing"), /UNKNOWN/);
  equal(mgr.diffOf("a-0-f").writes["src/m0.ts"], 'export const M0="p0";\n');
  await mgr.withEphemeralView("a-2", async () => {
    await rejects(() => mgr.withEphemeralView("a-2", () => undefined), /RESIDENT/);
  });

  const st = mgr.stats();
  deepEqual(
    [
      st.agentCount,
      st.totalMaterializations,
      st.totalShellDrops,
      mgr.hasAgent("a-0-f"),
      mgr.dropAgent("a-0-f"),
      mgr.hasAgent("a-0-f"),
    ],
    [1_001, 3, 3, true, true, false],
  );
  ok(st.memorySavedPct > 95);
});

test("tournament git merge-tree Best-of-N & bisection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initGit(dir);
  const base = g(dir, ["rev-parse", "main"]),
    W = (f: string, c: string) => ({ [f]: c });
  equal(loadBaseSnapshotFromGit(dir, base).files.get("src/a.ts"), "export const a=1;\n");
  const c1 = materializeOverlayCommit(dir, base, {
    id: "c1",
    writes: W("src/a.ts", "export const a=10;\n"),
    deletes: ["src/old.ts"],
  });
  const c2 = materializeOverlayCommit(dir, base, { id: "c2", writes: W("src/b.ts", "export const b=20;\n") });
  const cB = materializeOverlayCommit(dir, base, { id: "c3", writes: W("src/a.ts", "export const a=999;\n") });
  equal(mergeTreeTwoWay(dir, c1, c2, base).ok, true);
  deepEqual(mergeTreeTwoWay(dir, c1, cB, base).conflictFiles, ["src/a.ts"]);
  deepEqual(foldCommitsWithBisection(dir, base, []).accepted, []);

  const rec = await runSpeculativeTournament({
    repoRoot: dir,
    baseRef: "main",
    candidates: [
      { id: "win-a", writes: W("src/a.ts", "export const a=100;\n"), deletes: ["src/old.ts"] },
      { id: "win-b", writes: W("src/b.ts", "export const b=200;\n") },
      { id: "lose-s1", writes: W("src/c.ts", "SYNTAX_ERR") },
      { id: "conflict-a", writes: W("src/a.ts", "export const a=999;\n") },
      { id: "win-c", writes: W("src/c.ts", "export const c=300;\n") },
    ],
    evaluateStage1: async (o, v) =>
      Object.values(o.writes).join("\n").includes("SYNTAX_ERR")
        ? { passed: false, score: 0, reason: "syntax" }
        : { passed: v.exists("src/a.ts"), score: o.id === "conflict-a" ? 50 : 100, reason: "ok" },
  });
  deepEqual(
    [
      rec.schema,
      rec.ok,
      rec.worktreesCreated,
      rec.activeResidentViewsAfter,
      rec.eliminated,
      rec.accepted,
      rec.conflicted[0]?.conflictFiles,
    ],
    ["siso.isolate.tournament/1", true, 0, 0, ["lose-s1"], ["win-a", "win-b", "win-c"], ["src/a.ts"]],
  );
  ok(rec.bisectionSplits >= 1);
  equal(g(dir, ["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1);
  equal(g(dir, ["show", `${rec.winningTreeOid}:src/a.ts`]), "export const a=100;");
  equal(g(dir, ["ls-tree", "-r", "--name-only", rec.winningTreeOid]).includes("src/old.ts"), false);
});

test("pure-mutant-tier purity, canary, fallback & live workerd", async () => {
  equal(classifyMutantPurity("export function add(a,b){return a+b;} // node:fs").pure, true);
  for (const [s, c] of [
    ['import { readFileSync } from "node:fs";', "impure/node-io-import"],
    ['const f=()=>import("./a.js");', "impure/dynamic-import"],
    ['const f=()=>fetch("https://example.com");', "impure/network-global"],
    ["const f=()=>Date.now();", "impure/ambient-clock-or-rng"],
    ["const f=()=>process.env.X;", "impure/process-io"],
  ] as const)
    ok(classifyMutantPurity(s).reasons.includes(c));

  const mod = "export function clamp(x,m){if(x>m)return m;if(x<0)return 0;return x;}";
  match(synthesizeCanaryMutant(mod).mutatedSource, /SISO_CANARY/);
  match(synthesizeCanaryMutant("const x=1;").mutatedSource, /SISO_CANARY_ACTIVE/);
  const h = "if(clamp(15,10)!==10)throw 1;if(clamp(-2,10)!==0)throw 2;if(clamp(5,10)!==5)throw 3;";
  const muts = [
    { id: "m1", mutatedSource: mod.replace("x>m", "x<m") },
    { id: "m2", mutatedSource: mod.replace("x<0", "x>0") },
  ];
  const runP = (testHarnessSource: string, extra?: Partial<Parameters<typeof runPureMutantBatch>[0]>) =>
    runPureMutantBatch({ moduleSource: mod, testHarnessSource, mutants: muts, executionMode: "vm-isolate", ...extra });
  const vmR = await runP(h);
  deepEqual(
    [
      vmR.ok,
      vmR.canaryKilled,
      vmR.killScorePct,
      (await runP("const ok=true;")).reason,
      (await runP("throw 1;")).reason,
      (await runP(h, { executionMode: "workerd", env: { PATH: "" } })).ok,
    ],
    [true, true, 100, "ANTI_CHEAT_CANARY_SURVIVED", "BASELINE_FAILED", false],
  );

  const imp = 'import { readFileSync } from "node:fs"; export const f=()=>readFileSync("x");';
  const fb = await runPureMutantBatch({
    moduleSource: imp,
    testHarnessSource: "f();",
    mutants: muts,
    statefulFallback: async (r) => r.mutants.map((m) => ({ id: m.id, status: "killed", detail: "fb", durationMs: 1 })),
  });
  deepEqual(
    [
      (await runPureMutantBatch({ moduleSource: imp, testHarnessSource: "f();", mutants: muts })).fallbackRequired,
      fb.executor,
    ],
    [true, "stateful-fallback"],
  );

  const live = probeWorkerd();
  if (live.available && live.binaryPath !== null) {
    const lr = await runP(h, { executionMode: "workerd", workerdBinaryPath: live.binaryPath, poolSize: 4 });
    deepEqual([lr.ok, lr.executor, lr.canaryKilled, lr.killScorePct], [true, "workerd", true, 100]);
  } else equal(live.available, false);
});

test("bin/siso-isolate-exec.ts CLI modes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (argv: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> => {
    let out = "", err = "";
    const oO = process.stdout.write.bind(process.stdout),
      oE = process.stderr.write.bind(process.stderr);
    process.stdout.write = (c: string | Uint8Array) => {
      out += String(c);
      return true;
    };
    process.stderr.write = (c: string | Uint8Array) => { err += String(c); return true; };
    try {
      return { code: await cli(argv, env), out, err };
    } finally {
      process.stdout.write = oO;
      process.stderr.write = oE;
    }
  };
  deepEqual([(await run(["--help"])).code, (await run([])).code, (await run(["--bogus"])).code], [0, 2, 2]);
  match((await run(["-h"])).out, /usage: siso-isolate-exec/);
  match((await run(["--bogus"])).err, /^unknown --bogus\nusage:/);
  const workerd = mk(dir, "workerd", "#!/bin/sh\necho local-worker\n");
  const probe = await run(["--probe"], { PATH: "", SISO_WORKERD_BIN: workerd });
  equal(probe.code, 0);
  deepEqual(J(probe.out), {
    schema: "siso.isolate.probe/1",
    workerd: { available: true, binaryPath: workerd, version: "local-worker" },
    monty: probeMonty({}), gitMergeTree: { available: true, version: g(dir, ["--version"]) },
  });
  const demo = await run(["--demo-merge-tree"]);
  equal(demo.code, 0);
  const receipt = J(demo.out);
  deepEqual([receipt["worktreesCreated"], receipt["accepted"], receipt["eliminated"]],
    [0, ["a-clean", "b-clean"], ["bad-s1"]]);
  match(JSON.stringify(receipt["conflicted"]), /a-conflict.*src\/a.ts/);
  match(JSON.stringify(receipt["evaluated"]), /"score":50.*"score":0,"reason":"syntax"/);

  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  initGit(repo);
  const spec = join(dir, "spec.json");
  const base = g(repo, ["rev-parse", "HEAD"]);
  g(repo, ["commit", "--allow-empty", "-m", "later"]);
  const cands = [
    { id: "s1", writes: { "src/a.ts": "export const a=55;\n" } },
    { id: "s2", writes: { "src/b.ts": "export const b=66;\n" }, deletes: ["src/old.ts"] },
  ];
  writeFileSync(spec, JSON.stringify({ repoRoot: repo, baseRef: base, candidates: cands }));
  const tr = await run(["--tournament", spec]);
  deepEqual([tr.code, J(tr.out)["accepted"]], [0, ["s1", "s2"]]);
  equal(J(tr.out)["baseCommit"], base);
  const tree = String(J(tr.out)["winningTreeOid"]);
  equal(g(repo, ["show", tree + ":src/a.ts"]), "export const a=55;");
  equal(g(repo, ["ls-tree", "-r", "--name-only", tree]), "src/a.ts\nsrc/b.ts\nsrc/c.ts");
  const erase = [{ id: "erase", deletes: ["src/a.ts", "src/b.ts", "src/c.ts", "src/old.ts"] }];
  writeFileSync(spec, JSON.stringify({ repoRoot: repo, candidates: erase }));
  equal((await run(["--tournament", spec])).code, 1);
  for (const invalid of [null, { repoRoot: "", candidates: cands }, { repoRoot: repo, candidates: [] },
    { repoRoot: repo, candidates: [{ id: " " }] }, { repoRoot: repo, candidates: [{ id: "x", writes: { a: 3 } }] }]) {
    writeFileSync(spec, JSON.stringify(invalid));
    match((await run(["--tournament", spec])).err, /^INVALID_SPEC/);
  }
  match((await run(["--tournament"])).err, /^missing spec/);
  writeFileSync(join(dir, "bad.json"), '{"repoRoot":"","candidates":[]}');
  deepEqual(
    [
      (await run(["--tournament"])).code,
      (await run(["--tournament", join(dir, "no.json")])).code,
      (await run(["--tournament", join(dir, "bad.json")])).code,
    ],
    [2, 2, 2],
  );
});

test("CLI entrypoint propagates usage and demo failures", () => {
  const bin = "packages/isolate-exec/bin/siso-isolate-exec.ts";
  const usage = spawnSync(process.execPath, [bin, "--unknown"], { encoding: "utf8" });
  equal(usage.status, 2);
  match(usage.stderr, /^unknown --unknown/);
  const failed = spawnSync(process.execPath, [bin, "--demo-merge-tree"], { env: { PATH: "" }, encoding: "utf8" });
  equal(failed.status, 2);
  match(failed.stderr, /git.*ENOENT/);
});
