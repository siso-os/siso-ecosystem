import { test } from "node:test";
import assert from "node:assert/strict";
import { cull, renderRound, scoreRuns, shareRuns, swiss, validateCalibration, variants } from "../packages/crucible/index.ts";
import type { JudgedRun } from "../packages/crucible/index.ts";
import { compileDna, presetSpec } from "../packages/dna/index.ts";

const base = presetSpec("warm-atelier");
const candidates = variants(base);
const entries = candidates.map((v, i) => ({ ...v, score: 100 - i }));
const ids = cull(entries).map((v) => v.id);

test("50 unique, compilable variants cover all five axes and eight diverse elites survive", () => {
  assert.deepEqual(variants(base), candidates);
  assert.equal(candidates.length, 50);
  const axes = candidates.map(({ brand: b }) => {
    compileDna(b);
    const rad = typeof b.radius === "string" ? b.radius : `${b.radius.control}:${b.radius.card}`;
    return [b.polarity, rad, b.density, b.elevation, b.typeScale.ratio];
  });
  assert.equal(new Set(axes.map((x) => x.join("/"))).size, 50);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => new Set(axes.map((x) => x[i])).size), [2, 3, 4, 3, 4]);
  assert.equal(new Set(ids).size, 8);
  assert.equal(ids[0], "v01");
  assert.deepEqual(cull(entries), cull(entries.toReversed()));
  assert.throws(() => cull(entries.slice(0, 7)));
});

test("scoring rejects defects and missing craft measurements, penalises unbalanced ink, ignores timings", () => {
  const run: JudgedRun = {
    page: "v01.html", viewport: "390", pass: true, failures: [], screenshot: { file: "page", bytes: 1, sha256: "0".repeat(64) },
    evidence: { consoleErrors: [], pageErrors: [], clipped: [], ariaMissing: [], contrast: [], loadError: null },
    metrics: { consoleErrors: 0, pageErrors: 0, horizontalOverflowPx: 0, clippedInteractiveCount: 0, ariaMissingLabels: 0,
      contrastFailures: 0, interactiveCount: 0, keyboardReachableCount: 0, renderMs: 2, verticalRails: 4, inkRatio: 0.3,
      quadrantBalance: 1, apcaFailures: 0, tabularFailures: 0, copyFailures: 0 },
  };
  assert.equal(scoreRuns([run]), 9960);
  assert.equal(scoreRuns([{ ...run, pass: false }]), null);
  assert.equal(scoreRuns([{ ...run, metrics: { ...run.metrics, renderMs: 200 } }]), 9960);
  assert.equal(scoreRuns([{ ...run, metrics: { ...run.metrics, inkRatio: 0.75, quadrantBalance: 8 } }]), 9715);
  delete run.metrics.inkRatio;
  assert.equal(scoreRuns([run]), null);
});

test("Swiss replay pairs peers, avoids rematches, validates winners and ends after three rounds", () => {
  const history: string[][] = [];
  const opponents = new Set<string>();
  for (let round = 1; round <= 3; round++) {
    const bracket = swiss(ids, history);
    assert.equal(bracket.round, round);
    assert.equal(new Set(bracket.matches.flat()).size, 8);
    const wins = new Map(bracket.standings.map((r) => [r.id, r.wins]));
    for (const [a, b] of bracket.matches) {
      assert.equal(wins.get(a), wins.get(b));
      opponents.add([a, b].toSorted().join("/"));
    }
    history.push(bracket.matches.map(([a]) => a));
  }
  assert.equal(opponents.size, 12);
  assert.deepEqual(swiss(ids, history).matches, []);
  assert.equal(swiss(ids, history).standings[0]?.wins, 3);
  assert.throws(() => swiss(ids, [["x", "y", "z", "w"]]));
});

test("calibration validates Bedrock labels and pins, handles degeneracy and compares kappa exactly at 0.90", () => {
  const pairs = Array.from({ length: 100 }, (_, i) => ({ id: String(i), humanPass: i < 50, judgePass: i < 45 }));
  const input = { judgeModel: "fixture-1", promptHash: "a".repeat(64), pairs };
  const result = validateCalibration(input);
  assert.equal(result.accepted, true);
  assert.equal(result.kappa, 0.9);
  assert.deepEqual(result.fraction, ["4500", "5000"]);
  assert.equal(validateCalibration({ ...input, pairs: pairs.map((v, i) => ({ ...v, judgePass: i < 44 })) }).accepted, false);
  assert.equal(validateCalibration({ ...input, pairs: pairs.slice(0, 72) }).accepted, false);
  assert.equal(validateCalibration({ ...input, pairs: pairs.map((v) => ({ ...v, humanPass: true, judgePass: true })) }).kappa, null);
  assert.throws(() => validateCalibration({ ...input, promptHash: "" }));
  assert.throws(() => validateCalibration({ ...input, pairs: [{ humanPass: "A", judgePass: true }] }));
  assert.throws(() => validateCalibration({ ...input, pairs: [...pairs, pairs[0]] }));
});

test("Cold Living exposes a single checked view, sandboxes content and hides variant identifiers", () => {
  const html = renderRound([["alpha", "beta"]], { alpha: '<p title="a">A</p>', beta: "</iframe><script>alert(1)</script>" });
  assert.equal(html.match(/ checked/g)?.length, 1);
  assert.equal(html.match(/<iframe sandbox/g)?.length, 2);
  assert.doesNotMatch(html, /alpha|beta|<script>/);
  assert.match(html, /input:checked\+label\+iframe/);
  assert.throws(() => renderRound([["a", "b"]], {}));
});

test("shareRuns runs every page once, spread over the lanes in turn, and keeps every lane's runs", async () => {
  const pages = ["a", "b", "c", "d", "e", "f", "g"];
  const asked: [number, string[]][] = [];
  const runs = await shareRuns(pages, 4, async (share, lane) => {
    asked.push([lane, share]);
    return { runs: share.map((p) => `${lane}:${p}`) };
  });
  assert.deepEqual(asked.toSorted((x, y) => x[0] - y[0]), [[1, ["a", "e"]], [2, ["b", "f"]], [3, ["c", "g"]], [4, ["d"]]]);
  assert.deepEqual(runs, ["1:a", "1:e", "2:b", "2:f", "3:c", "3:g", "4:d"]);
  assert.deepEqual(await shareRuns([], 2, async (share) => ({ runs: share })), []);
});
