import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../../contract/contract.api.ts";
import { nextWork } from "../../flywheel/bin/siso-next-work.ts";
import { makeTmp } from "../../../test-support/support.ts";
import { main as rdLabMain } from "../bin/siso-radar-rd-lab.ts";
import { buildFlywheelRadarJson, buildPrBundles } from "../src/flywheel-bridge.ts";
import {
  buildCapBoxFalsifierTemplate,
  collectKnownAndArchivedSlugs,
  extractGithubSlugs,
  ingestPeopleGraph,
  loadGoalDomains,
} from "../src/people-graph-ingest.ts";
import { loadRadar, type Candidate, type Radar, type Receipt } from "../src/registry.ts";

const RADAR = join(dirname(fileURLToPath(import.meta.url)), ".."),
  ROOT = join(RADAR, "../.."),
  BIN = join(RADAR, "bin", "siso-radar-rd-lab.ts"),
  NOW = "2026-12-13T12:00:00Z";
const wf = (p: string, v: unknown): void => writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
const obj = (s: string): Record<string, unknown> => {
  const v = parseJson(s);
  assert.ok(isRecord(v));
  return v;
};
const mk = (id: string, o: Partial<Candidate> = {}): Candidate => ({
  id,
  name: id,
  dimension: "D10",
  bottleneck: null,
  status: "CANDIDATE",
  grade: "PRIMARY",
  receipt: null,
  falsifier: "f",
  note: "MIT",
  ...o,
});
const rcOf = (id: string, candidate: string, o: Partial<Receipt> = {}): Receipt => ({
  id,
  candidate,
  claim: "ok",
  grade: "MEASURED",
  provenance: "2026-12-12",
  source: "local",
  machine: "arm64",
  n: 5,
  verdict: "PROMOTE",
  multiplier: null,
  metrics: {},
  caveats: [],
  ...o,
});
const cli = (a: readonly string[]) => {
  let stdout = "",
    stderr = "";
  return {
    status: rdLabMain(
      a,
      {
        write: (s) => {
          stdout += s;
        },
      },
      {
        write: (s) => {
          stderr += s;
        },
      },
    ),
    stdout,
    stderr,
  };
};

test("people-graph helpers: slugs, dedupe sets, goals, cap-box template", () => {
  assert.deepEqual(
    extractGithubSlugs(
      "https://github.com/acme/fast.git, http://github.com/Beta/mut) https://github.com/topics/rust https://github.com/orgs/x https://github.com/acme/issues",
    ),
    ["acme/fast", "Beta/mut"],
  );
  assert.match(buildCapBoxFalsifierTemplate("acme-fast"), /cap-box.*--candidate acme-fast /);
  assert.match(buildCapBoxFalsifierTemplate("BAD!"), /--candidate candidate /);
  const { existing, archived } = collectKnownAndArchivedSlugs(
    RADAR,
    join(ROOT, "corpus/infra/oss-physics-breakers.json"),
  );
  assert.ok(
    existing.has("cloudflare/workerd") &&
      existing.has("gepa-ai/gepa") &&
      archived.has("github/stack-graphs") &&
      archived.has("daytonaio/daytona"),
  );
  assert.ok(loadGoalDomains(join(ROOT, "IMPOSSIBLE-GOALS.json")).some((g) => g.id === "ig-01-mutate-152"));
});

test("ingestPeopleGraph scans fixtures, deduplicates existing+archived, scores goals", (t) => {
  const tmp = makeTmp(t, "pg-"),
    g = join(tmp, "g"),
    r = join(tmp, "r"),
    S = "novellabs/fast-mutator",
    U = `https://github.com/${S}`;
  const c = join(g, "library/alice/2026-11-10_repo-nov"),
    tk = join(g, "library/bob/2026-11-12_talk"),
    phys = join(tmp, "p.json"),
    gp = join(tmp, "g.json");
  for (const d of [c, tk, r]) mkdirSync(d, { recursive: true });
  wf(join(r, "candidates.json"), { candidates: [{ id: "a", repo: "https://github.com/already/tracked" }] });
  wf(phys, {
    candidates: [{ id: "p", repo: "https://github.com/physics/tracked" }],
    archivedDoNotBuildOn: ["deadorg/archived-tool (archived)"],
  });
  wf(gp, {
    schema: "siso.impossible-goals/1",
    goals: [
      { id: "ig-01-mutate", title: "Mutant Speed", domain: "bedrock-verification", metric: "ms", roiWeight: 10 },
      { id: "ig-02-agent", title: "Agent Tokens", domain: "agent-dx", metric: "tok", roiWeight: 9 },
    ],
  });
  wf(join(c, "summary.md"), `# ${S}\n${U}\nFast mutation sandbox harness.`);
  wf(join(c, "meta.json"), { url: U, title: S, person: "alice", topics: ["mutation", "sandbox"] });
  wf(
    join(c, "claims.jsonl"),
    `${JSON.stringify({
      speaker: "alice",
      claim: "mutant oracle latency",
      source: U,
      topics: ["mutation", "oracle"],
      importance: 5,
      quote_verified: true,
    })}\nbad-json\n${JSON.stringify({
      speaker: "alice",
      claim: "https://github.com/already/tracked https://github.com/deadorg/archived-tool",
      source: "https://youtube.com/watch?v=x",
      importance: 2,
    })}`,
  );
  wf(join(tk, "summary.md"), `# T\n${U} https://github.com/physics/tracked https://github.com/sideorg/widget`);
  wf(join(g, "KNOWLEDGE.md"), "# K\nhttps://github.com/sideorg/widget");
  const opts = { peopleGraphDir: g, radarDir: r, physicsBreakersPath: phys, impossibleGoalsPath: gp, nowIso: NOW };
  const rep = ingestPeopleGraph({ ...opts, limit: 10 });
  assert.deepEqual(
    [
      rep.schema,
      rep.scannedFiles,
      rep.totalReposFound,
      rep.dedupedExistingCount,
      rep.dedupedArchivedCount,
      rep.proposals.length,
    ],
    ["siso.radar.intake-proposal/1", 5, 5, 2, 1, 2],
  );
  const top = rep.proposals[0];
  assert.ok(
    top &&
      top.slug === S &&
      top.bottleneckDomain === "bedrock-verification" &&
      top.suggestedRadarEntry.dimension === "D06",
  );
  assert.deepEqual(top.speakers, ["alice", "bob"]);
  assert.ok(
    top.provenance.every((p) => !p.startsWith("/")) &&
      top.score > (rep.proposals[1]?.score ?? 0) &&
      top.capBoxFalsifier.includes("cap-box"),
  );
  assert.deepEqual(ingestPeopleGraph({ ...opts, limit: 1 }).proposals[0], top);
  assert.throws(() => ingestPeopleGraph({ peopleGraphDir: join(tmp, "nope"), radarDir: r, nowIso: NOW }), /not found/);
  assert.throws(() => ingestPeopleGraph({ ...opts, limit: 0 }), /limit/);
});

test("buildFlywheelRadarJson consumed cleanly by siso-next-work.ts including TTL expiry", (t) => {
  const tmp = makeTmp(t, "fw-"),
    repo = join(tmp, "repo"),
    rec = join(repo, ".siso/receipts"),
    tree = "a".repeat(40);
  mkdirSync(rec, { recursive: true });
  wf(join(repo, "INVARIANTS.json"), { invariants: [] });
  wf(join(repo, "ASSUMPTIONS.json"), { assumptions: [] });
  wf(join(repo, "feature-map.json"), { schema: "siso.feature-map/1", features: [] });
  for (const [k, v] of [
    [
      "check.json",
      {
        runs: [1, 2, 3].map(() => ({
          exit: 0,
          steps: [
            { name: "sandbox-spawn", ms: 800 },
            { name: "lint", ms: 200 },
          ],
        })),
      },
    ],
    ["pass-k.json", { ok: true, quarantine: [] }],
    ["audit.json", { hard: 0, findings: [] }],
    ["every-test-runs.json", { orphans: [] }],
    ["mutants-ledger.json", { mutants: [], error: [], K: [] }],
    ["seeds.json", { freshRuns: 10, failing: [] }],
  ] as const)
    wf(join(rec, k), { tree, ...v });

  const syn: Radar = {
    ...loadRadar(RADAR),
    candidates: [
      mk("trial-bn", {
        bottleneck: "sandbox-spawn",
        trial: {
          level: "tool",
          revision: "abc",
          license: "MIT",
          target: "packages/radar/candidates.json",
          stage: "sandbox-spawn",
          baseline: "bwrap",
          metric: "ms",
          scope: "pilot",
        },
      }),
      mk("needs-falsifier"),
      mk("fresh-measured", { bottleneck: "sandbox-spawn", grade: "MEASURED", receipt: "rc-20261212" }),
    ],
    benchmarks: {
      schema: "siso.radar.benchmarks.v2",
      runs: {},
      receipts: { "rc-20261212": rcOf("rc-20261212", "fresh-measured") },
    },
  };
  const fw = buildFlywheelRadarJson(syn, NOW, 30);
  assert.deepEqual(
    [
      fw.schema,
      fw.candidates.find((x) => x.id === "fresh-measured")?.measuredAt,
      fw.candidates.find((x) => x.id === "needs-falsifier")?.measuredAt,
    ],
    ["siso.radar.flywheel/1", "2026-12-12", null],
  );
  wf(join(rec, "radar.json"), fw);
  const base = {
    repo,
    receipts: rec,
    tree,
    attempts: null,
    mu: null,
    lambda: null,
    share: 0.25,
    consumers: 1,
    limit: 20,
    only: null,
  };
  const r1 = nextWork({ ...base, now: NOW });
  assert.equal(r1.exit, 0);
  assert.equal(
    (r1.out["inputs"] as Array<{ name: string; state: string }>).find((i) => i.name === "radar.json")?.state,
    "fresh",
  );
  const qIds = (r1.out["queue"] as Array<{ id: string }>).map((q) => q.id);
  assert.ok(
    qIds.includes("R4:bench:trial-bn") &&
      qIds.includes("R6:build-falsifier:needs-falsifier") &&
      !qIds.some((id) => id.includes("fresh-measured")),
  );
  assert.ok(
    (nextWork({ ...base, now: "2027-02-01T12:00:00Z" }).out["held"] as Array<{ id: string }>).some(
      (h) => h.id === "R4:bench:fresh-measured",
    ),
  );
  assert.throws(() => buildFlywheelRadarJson(syn, NOW, 0), /ttlDays/);
});

test("buildPrBundles: fail-closed planted checks, missing receipts, archived traps, fences, rails", () => {
  const pass = {
    verdict: "PROMOTE",
    runs: 5,
    machine: "arm64",
    metrics: { falsePositives: 0, speedup: 2.5, planted: { caught: 5, missed: 0, "wrong-failure": 0, infra: 0 } },
    plantedRun: { exitCodes: [1, 1, 1, 1, 1] },
  };
  const runs = {
    "run-rej": { verdict: "REJECT" },
    "no-plant": { verdict: "PROMOTE", runs: 5, falsePositives: 0 },
    "bad-plant": { ...pass, plantedRun: { exitCodes: [1, 0, 1, 1, 1] } },
    "sum-miss": {
      ...pass,
      metrics: { falsePositives: 0, planted: { caught: 4, missed: 1, "wrong-failure": 0, infra: 0 } },
    },
    "low-runs": { ...pass, runs: 3, plantedRun: { exitCodes: [1, 1, 1] } },
    "bad-fp": { ...pass, metrics: { falsePositives: 1 } },
    "keep-run": { ...pass, verdict: "KEEP-IN-RADAR" },
    "arch-trap": pass,
    "hook-agpl": pass,
    "omarchy-ok": pass,
  };
  const syn: Radar = {
    ...loadRadar(RADAR),
    candidates: [
      mk("adopt", { status: "ADOPT" }),
      mk("rej", { status: "REJECT" }),
      ..."no-ev run-rej no-plant bad-plant sum-miss low-runs bad-fp keep-run".split(" ").map((id) => mk(id)),
      mk("miss-rc", { receipt: "nope" }),
      mk("wrong-rc", { receipt: "rc-w" }),
      mk("unm-rc", { receipt: "rc-u" }),
      mk("keep-rc", { receipt: "rc-k" }),
      mk("arch-trap", { repo: "https://github.com/slsa-framework/slsa-verifier" }),
      mk("hook-agpl", { repo: "https://github.com/skyvern-ai/skyvern", note: "AGPL-3.0 CLI hook via hooks.manifest" }),
      mk("omarchy-ok", { note: "MIT systemd gateway daemon" }),
      mk("from-rc", { grade: "MEASURED", receipt: "rc-ok", note: "MIT core" }),
    ],
    benchmarks: {
      schema: "siso.radar.benchmarks.v2",
      receipts: {
        "rc-ok": rcOf("rc-ok", "from-rc", { multiplier: { x: 2, metric: "ms", machine: "arm64" } }),
        "rc-w": rcOf("rc-w", "other"),
        "rc-u": rcOf("rc-u", "unm-rc", { grade: "PRIMARY" }),
        "rc-k": rcOf("rc-k", "keep-rc", { verdict: "KEEP-IN-RADAR" }),
      },
      runs,
    },
  };
  const rep = buildPrBundles(syn, NOW);
  assert.deepEqual([rep.schema, rep.eligibleCount], ["siso.radar.pr-bundle/1", 3]);
  assert.deepEqual(
    rep.bundles.map((b) => [b.candidateId, b.targetRepo, b.fence, b.evidence.source]),
    [
      ["from-rc", "siso-ecosystem", "DIRECT", "receipt"],
      ["hook-agpl", "harness-hooks", "PROCESS", "run"],
      ["omarchy-ok", "siso-omarchy", "DIRECT", "run"],
    ],
  );
  const hb = rep.bundles.find((b) => b.candidateId === "hook-agpl");
  assert.ok(
    hb?.licenseChecklist.some((l) => l.includes("PROCESS-only")) &&
      hb.licenseChecklist.some((l) => l.includes("License trap")),
  );
  const rej = new Map(rep.rejected.map((r) => [r.candidateId, r.reasonCode]));
  for (const [id, code] of [
    ["no-ev", "MISSING_EVIDENCE"],
    ["run-rej", "RUN_REJECTED"],
    ["no-plant", "PLANTED_CHECK_MISSING"],
    ["bad-plant", "PLANTED_CHECK_FAILED"],
    ["sum-miss", "PLANTED_CHECK_FAILED"],
    ["low-runs", "INSUFFICIENT_RUNS"],
    ["bad-fp", "FALSE_POSITIVES_EXCEEDED"],
    ["keep-run", "VERDICT_NOT_PROMOTE"],
    ["miss-rc", "MISSING_RECEIPT"],
    ["wrong-rc", "RECEIPT_OWNER_MISMATCH"],
    ["unm-rc", "UNMEASURED_RECEIPT"],
    ["keep-rc", "VERDICT_NOT_PROMOTE"],
    ["arch-trap", "ARCHIVED_LICENSE_TRAP"],
  ] as const)
    assert.equal(rej.get(id), code, id);
});

test("siso-radar-rd-lab CLI: --help, --ingest, --flywheel-json, --pr-bundles, errors, bin spawn", (t) => {
  const tmp = makeTmp(t, "rd-"),
    g = join(tmp, "g");
  mkdirSync(join(g, "library/dev/2026-12-01_repo-demo"), { recursive: true });
  wf(
    join(g, "library/dev/2026-12-01_repo-demo/summary.md"),
    "# demo/tool\nhttps://github.com/demo/tool\nFast lint tool.",
  );
  assert.equal(cli(["--help"]).status, 0);
  for (const bad of [
    [],
    ["--ingest"],
    ["--ingest", "--pr-bundles"],
    ["--ingest", "--people-graph", g, "--limit", "0"],
    ["--flywheel-json", "--ttl-days", "0"],
    ["--pr-bundles", "--now", "bad"],
    ["--nope"],
  ])
    assert.equal(cli(bad).status, 2);
  assert.equal(
    obj(cli(["--ingest", "--people-graph", g, "--limit", "5", "--radar-dir", RADAR, "--now", NOW]).stdout)["schema"],
    "siso.radar.intake-proposal/1",
  );
  assert.equal(
    obj(cli(["--flywheel-json", "--radar-dir", RADAR, "--now", NOW]).stdout)["schema"],
    "siso.radar.flywheel/1",
  );
  const pr = obj(cli(["--pr-bundles", "--radar-dir", RADAR, "--now", NOW]).stdout);
  const ids = new Set((pr["bundles"] as Array<{ candidateId: string }>).map((b) => b.candidateId));
  assert.ok(
    pr["schema"] === "siso.radar.pr-bundle/1" && ids.has("pydantic-monty") && ids.has("workerd-dynamic-loader"),
  );
  assert.equal(spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" }).status, 0);
});

test("siso-radar-rd-lab CLI: --twin-sim and --skill-tournament are file-driven and fail closed", (t) => {
  const dir = makeTmp(t, "rd-lab-modes"),
    cafe = join(ROOT, "packages/edg/examples/cafe-ops.edg.json"),
    run = (a: string[]): { code: number; out: string; err: string } => {
      let out = "",
        err = "";
      const code = rdLabMain(
        a,
        { write: (s: string) => ((out += s), true) },
        { write: (s: string) => ((err += s), true) },
      );
      return { code, out, err };
    };
  const twin = join(dir, "twin.json");
  wf(twin, { spec: JSON.parse(readFileSync(cafe, "utf8")), seeds: [], txs: [] });
  const tw = run(["--twin-sim", twin, "--now", NOW]);
  assert.equal(tw.code, 0, tw.err);
  assert.equal(obj(tw.out)["schema"], "siso.edg.twin-report/1");
  const base = { id: "base", content: "Do the thing." },
    cand = { id: "cand", content: "Do the thing, check first." },
    tourney = join(dir, "tourney.json");
  wf(tourney, {
    baseline: base,
    candidates: [cand],
    tasks: [{ id: "t1", description: "t1" }],
    canaries: [{ id: "c1", description: "c1", plantedFailure: "x" }],
    results: {
      "base|t1": { passed: false, tokens: 10 },
      "cand|t1": { passed: true, tokens: 10 },
      "base|c1": { caught: true, tokens: 1 },
      "cand|c1": { caught: true, tokens: 1 },
    },
  });
  const tt = run(["--skill-tournament", tourney, "--now", NOW]);
  assert.equal(tt.code, 0, tt.err);
  assert.equal(obj(tt.out)["schema"], "siso.evolve.skill-tournament/1");
  assert.equal(run(["--twin-sim", twin, "--skill-tournament", tourney]).code, 2);
  assert.equal(run(["--twin-sim", join(dir, "missing.json")]).code, 2);
});

test("flywheel keeps candidate evidence, applies TTL bounds and gives a measured rejection precedence", () => {
  const candidate = mk("candidate", { receipt: "rc", repo: "acme/example", bottleneck: "sandbox-spawn" });
  const radar: Radar = {
    ...loadRadar(RADAR), candidates: [candidate],
    benchmarks: { schema: "siso.radar.benchmarks.v2", receipts: { rc: rcOf("rc", candidate.id) },
      runs: { candidate: { verdict: "REJECT" } } },
  };
  for (const ttlDays of [1, 365]) {
    assert.deepEqual(buildFlywheelRadarJson(radar, NOW, ttlDays), {
      schema: "siso.radar.flywheel/1", generatedAt: NOW,
      candidates: [{ ...candidate, stage: "sandbox-spawn", verdict: "REJECT", measuredAt: "2026-12-12", ttlDays }],
    });
  }
  for (const ttl of [0, 366, 1.5]) assert.throws(() => buildFlywheelRadarJson(radar, NOW, ttl), /ttlDays/);
});
