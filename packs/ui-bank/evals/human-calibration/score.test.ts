import test from "node:test";
import assert from "node:assert/strict";
import { score } from "./score.ts";
// Fixture-only, including simulated provenance for threshold tests.
const pairs = ["A", "A", "B", "B"].map((human, i) => ({
  id: String(i),
  human,
  gate: i % 2 ? "A" : "B",
  crucible: human,
}));
const run = (rows: unknown[], source = "fixture") =>
  score(JSON.stringify({ source, pairs: rows }));
test("chance and perfect agreement", () => {
  const r = run(pairs);
  assert.equal(r.gate.tp, 1);
  assert.equal(r.crucible.tp, 2);
  assert.deepEqual(
    [r.gate.kappa, r.gate.precision, r.gate.recall, r.crucible.kappa],
    [0, 0.5, 0.5, 1],
  );
  assert.deepEqual(
    r.gate.disagreements.map((d) => d.id),
    ["0", "3"],
  );
});
test("threshold and fixture exclusion", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    ...pairs[i % 4],
    id: String(i),
  }));
  assert.equal(run(rows).human_verdicts, 0);
  assert.equal(run(rows.slice(1), "human").status, "diagnostic-only");
  assert.equal(run(rows, "human").status, "human-comparison");
});
test("undefined denominators", () => {
  assert.equal(run([]).gate.precision, null);
  assert.equal(run([pairs[1]]).gate.kappa, null);
});
test("invalid rows", () => {
  assert.throws(() => run([...pairs, ...pairs]));
  assert.throws(() => run([{ ...pairs[0], gate: "tie" }]));
  assert.throws(() => run([], "unknown"));
});
