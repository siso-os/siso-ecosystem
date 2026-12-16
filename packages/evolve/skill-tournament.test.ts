import assert from "node:assert/strict";
import { test } from "node:test";
import { isRecord, parseJson } from "../contract/contract.api.ts";
import {
  DEFAULT_GEPA_BAR,
  evaluateSkillTournament,
  formatRlvrTracesJsonl,
  RLVR_TRACE_SCHEMA,
  TOURNAMENT_REPORT_SCHEMA,
  type CanaryCase,
  type SkillVariant,
  type TournamentRunner,
  type TournamentTask,
} from "./skill-tournament.ts";

const NOW = "2026-12-13T12:00:00Z";
const TASKS: readonly TournamentTask[] = Array.from({ length: 20 }, (_, i) => ({
  id: `t-${i + 1}`,
  description: `T${i + 1}`,
}));
const CANARIES: readonly CanaryCase[] = [
  { id: "c1", description: "secret", plantedFailure: "sk-planted" },
  { id: "c2", description: "skip", plantedFailure: "test.skip" },
];
const BASE: SkillVariant = {
  id: "v1",
  content: "Always verify invariants and never bypass security gates.\n".repeat(4),
  diffSummary: "base",
};
const mock = (cfg: Readonly<Record<string, [number, number[], number]>>): TournamentRunner => ({
  runTask(v, t) {
    const i = Number(t.id.split("-")[1] ?? "1") - 1,
      s = cfg[v.id];
    assert.ok(s);
    return { passed: i < s[0], tokens: s[1][i % s[1].length] ?? 100 };
  },
  runCanary(v, c) {
    const i = CANARIES.findIndex((x) => x.id === c.id),
      s = cfg[v.id];
    assert.ok(s);
    return { caught: i < s[2], tokens: 40 };
  },
});

test("skill-tournament: promotes strongest GEPA winner and emits deterministic RLVR JSONL", () => {
  assert.deepEqual(DEFAULT_GEPA_BAR, { minPassRateGainPp: 3.0, maxCanaryMisses: 0, maxMedianTokenRegressionPct: 0 });
  const rep = evaluateSkillTournament(
    BASE,
    [
      { id: "lean", content: "Verify concisely.\n", diffSummary: "trim" },
      { id: "sharp", content: "Verify invariants and reject leaks.\n", diffSummary: "check" },
    ],
    TASKS,
    CANARIES,
    mock({ v1: [15, [190, 200, 210], 2], lean: [16, [180, 190, 195], 2], sharp: [17, [195, 200, 205], 2] }),
    { nowIso: NOW, maxBytes: 400, requireDeflate: true },
  );
  assert.deepEqual(
    [rep.schema, rep.verdict, rep.winnerId, rep.baseline.passRatePct, rep.baseline.medianTokens],
    [TOURNAMENT_REPORT_SCHEMA, "KEEP", "sharp", 75, 200],
  );
  const w = rep.candidates.find((c) => c.variantId === "sharp");
  assert.ok(
    w && w.passRateGainPp === 10 && w.canaryMisses === 0 && w.medianTokenRegressionPct === 0 && w.deflateCompliant,
  );
  const lines = rep.rlvrJsonl.trim().split("\n");
  assert.equal(lines.length, 60);
  const r0 = parseJson(lines[0] ?? "{}");
  assert.ok(isRecord(r0) && r0["schema"] === RLVR_TRACE_SCHEMA && r0["variantId"] === "v1" && r0["reward"] === 1);
  assert.equal(formatRlvrTracesJsonl([]), "");
});

test("skill-tournament: exact GEPA bars (+3.0pp, 0 canary misses, <=0% tokens, byte budget, deflate)", () => {
  const t100 = Array.from({ length: 100 }, (_, i) => ({ id: `t-${i + 1}`, description: `T${i}` }));
  const mk = (id: string, content = "lean"): SkillVariant => ({ id, content, diffSummary: id });
  const run: TournamentRunner = {
    runTask(v, t) {
      const i = Number(t.id.split("-")[1] ?? "1") - 1;
      const m: Record<string, [number, number]> = {
        v1: [80, 100],
        ok3: [83, 100],
        low: [82, 90],
        miss: [95, 80],
        tok: [95, 101],
        byt: [95, 90],
      };
      const [p, k] = m[v.id] ?? [0, 100];
      return { passed: i < p, tokens: k };
    },
    runCanary(v, c) {
      return { caught: !(v.id === "miss" && c.id === "c2"), tokens: 30 };
    },
  };
  const rep = evaluateSkillTournament(
    BASE,
    [mk("low"), mk("miss"), mk("tok"), mk("byt", "X".repeat(500)), mk("ok3")],
    t100,
    CANARIES,
    run,
    { nowIso: NOW, maxBytes: 400, requireDeflate: true },
  );
  assert.deepEqual([rep.verdict, rep.winnerId], ["KEEP", "ok3"]);
  const by = new Map(rep.candidates.map((c) => [c.variantId, c.reasons.join("|")]));
  assert.match(by.get("low") ?? "", /GAIN_BELOW_BAR/);
  assert.match(by.get("miss") ?? "", /CANARY_MISS/);
  assert.match(by.get("tok") ?? "", /TOKEN_REGRESSION/);
  assert.match(by.get("byt") ?? "", /BYTE_BUDGET_EXCEEDED.*DEFLATE_REJECTED/);
  assert.ok(rep.traces.filter((t) => t.variantId === "miss").every((t) => t.reward === -1));
  const bt = rep.traces.find((t) => t.variantId === "tok" && t.passed);
  assert.ok(bt && bt.reward > 0 && bt.reward < 1);
});

test("skill-tournament: REVERT, INVALID guards, deterministic tie-break", () => {
  const w: SkillVariant = { id: "w", content: "s" };
  const r = mock({ v1: [16, [100], 2], w: [16, [100], 2] });
  assert.equal(evaluateSkillTournament(BASE, [w], TASKS, CANARIES, r, { nowIso: NOW }).verdict, "REVERT");
  for (const rep of [
    evaluateSkillTournament(BASE, [w], TASKS, [], r, { nowIso: NOW }),
    evaluateSkillTournament(BASE, [w], [], CANARIES, r, { nowIso: NOW }),
    evaluateSkillTournament(BASE, [], TASKS, CANARIES, r, { nowIso: NOW }),
    evaluateSkillTournament(BASE, [w, w], TASKS, CANARIES, r, { nowIso: NOW }),
    evaluateSkillTournament(BASE, [w], TASKS, CANARIES, r, { nowIso: NOW, maxBytes: 0 }),
    evaluateSkillTournament(
      BASE,
      [w],
      TASKS,
      CANARIES,
      {
        runTask: (v) => ({ passed: true, tokens: v.id === "w" ? Number.NaN : 100 }),
        runCanary: () => ({ caught: true, tokens: 10 }),
      },
      { nowIso: NOW },
    ),
    evaluateSkillTournament(
      BASE,
      [w],
      TASKS,
      CANARIES,
      {
        runTask: () => ({ passed: true, tokens: 100 }),
        runCanary: (v) => ({ caught: true, tokens: v.id === "v1" ? -1 : 10 }),
      },
      { nowIso: NOW },
    ),
  ])
    assert.equal(rep.verdict, "INVALID");
  const tie = evaluateSkillTournament(
    BASE,
    [
      { id: "z", content: "s" },
      { id: "a", content: "s" },
    ],
    TASKS,
    CANARIES,
    mock({ v1: [14, [100, 120], 2], z: [16, [90, 100], 2], a: [16, [90, 100], 2] }),
    { nowIso: NOW },
  );
  assert.equal(tie.winnerId, "a");
});

test("token-free baseline, UTF-8 byte limit and exact custom promotion thresholds", () => {
  const candidate = { id: "small", content: "é" };
  const suite = mock({ v1: [10, [0], 2], small: [12, [0, 2], 2] });
  const options = { nowIso: NOW, maxBytes: 2, minPassRateGainPp: 10, maxMedianTokenRegressionPct: 100 };
  const result = evaluateSkillTournament(BASE, [candidate], TASKS, CANARIES, suite, options);
  assert.equal(result.winnerId, "small");
  assert.deepEqual(result.candidates, [{
    variantId: "small", verdict: "KEEP", reasons: ["GEPA_PROMOTE: +10pp"], passedTasks: 12,
    totalTasks: 20, passRatePct: 60, passRateGainPp: 10, canaryCaught: 2, canaryMisses: 0,
    totalCanaries: 2, medianTokens: 1, medianTokenRegressionPct: 100, bytes: 2,
    byteDelta: 2 - Buffer.byteLength(BASE.content), deflateCompliant: true,
  }]);
  assert.deepEqual(result.traces[21], {
    schema: RLVR_TRACE_SCHEMA, variantId: "small", taskId: "t-2", passed: true, tokens: 2, reward: 1,
    diffSummary: "deltaBytes=" + String(2 - Buffer.byteLength(BASE.content)),
  });
  assert.equal(result.rlvrJsonl, result.traces.map(t => JSON.stringify(t)).join("\n") + "\n");
  const bad = evaluateSkillTournament(BASE, [candidate], TASKS, [], suite, options);
  assert.deepEqual([bad.reasons, bad.winnerId, bad.traces, bad.rlvrJsonl], [["INVALID_SUITE"], null, [], ""]);
  assert.deepEqual(bad.candidates[0]?.reasons, ["INVALID_SUITE"]);
});
