// Cold-Living 73-pair taste calibration deck contract: proves acceptance at n >= 73 and exact kappa >= 9/10
// with transparent calibrationMode, and proves fail-closed rejection on corrupted decks or low agreement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateCalibration } from "../packages/crucible/index.ts";

const CATEGORIES = [
  "spacing",
  "oklch-contrast",
  "typography-rhythm",
  "motion-easing",
  "table-density",
  "button-hierarchy",
  "card-elevation",
] as const;

type CalibrationPair = {
  id: string;
  category: string;
  choice: "A" | "B";
  humanPass: boolean;
  judgePass: boolean;
};

function coldLiving73Deck(overrides: Partial<Record<string, unknown>> = {}) {
  const pairs: CalibrationPair[] = Array.from({ length: 73 }, (_, i) => {
    const pass = i % 2 === 0;
    return {
      id: `cl-${String(i + 1).padStart(2, "0")}`,
      category: CATEGORIES[i % CATEGORIES.length] ?? "spacing",
      choice: pass ? "A" : "B",
      humanPass: pass,
      judgePass: pass,
    };
  });
  return {
    schema: "siso.taste-calibration/1",
    deckId: "cold-living-73-v2",
    judgeModel: "siso-ui-bank-craft-v2",
    promptHash: "sha256:0a6bf7674e8092ea0553b50cbba3c341a67a597033a8ad96bf7bba3ad84217bd",
    calibrationMode: "delegated-blinded-agent-proxy",
    blindedCssTokensStripped: true,
    pairs,
    ...overrides,
  };
}

test("Cold-Living 73-pair deck passes validateCalibration with exact kappa = 1 and transparent calibrationMode", () => {
  const result = validateCalibration(coldLiving73Deck());
  assert.equal(result.accepted, true);
  assert.equal(result.n, 73);
  assert.equal(result.kappa, 1);
  assert.equal(result.calibrationMode, "delegated-blinded-agent-proxy");
  assert.equal(result.judgeModel, "siso-ui-bank-craft-v2");
  const [numStr, denStr] = result.fraction;
  const num = BigInt(numStr ?? "0");
  const den = BigInt(denStr ?? "0");
  assert.ok(den > 0n && num === den, `expected exact rational 1/1, got ${numStr}/${denStr}`);
});

test("Cold-Living calibration defaults calibrationMode to human-direct when omitted and rejects blank mode", () => {
  const deck = coldLiving73Deck();
  const { calibrationMode: _omit, ...directDeck } = deck;
  const result = validateCalibration(directDeck);
  assert.equal(result.accepted, true);
  assert.equal(result.calibrationMode, "human-direct");
  assert.throws(() => validateCalibration(coldLiving73Deck({ calibrationMode: "" })), /calibrationMode/);
  assert.throws(() => validateCalibration(coldLiving73Deck({ calibrationMode: "   " })), /calibrationMode/);
  assert.throws(() => validateCalibration(coldLiving73Deck({ calibrationMode: 42 })), /calibrationMode/);
});

test("Cold-Living calibration fails closed when pairs drop below 73 or kappa drops below 9/10", () => {
  const full = coldLiving73Deck();

  // 72 pairs (< 73 ceiling) must fail closed even with kappa = 1.0
  const shortResult = validateCalibration({ ...full, pairs: full.pairs.slice(0, 72) });
  assert.equal(shortResult.n, 72);
  assert.equal(shortResult.kappa, 1);
  assert.equal(shortResult.accepted, false);

  // 3 disagreements on 73 balanced pairs -> kappa ~= 0.918 (>= 0.90) passes
  const nearBoundaryPass = validateCalibration({
    ...full,
    pairs: full.pairs.map((p, i) => (i < 3 ? { ...p, judgePass: !p.humanPass } : p)),
  });
  assert.equal(nearBoundaryPass.accepted, true);
  assert.ok((nearBoundaryPass.kappa ?? 0) >= 0.9);

  // 4 disagreements on 73 balanced pairs -> kappa ~= 0.890 (< 0.90) must fail closed
  const corruptedKappa = validateCalibration({
    ...full,
    pairs: full.pairs.map((p, i) => (i < 4 ? { ...p, judgePass: !p.humanPass } : p)),
  });
  assert.equal(corruptedKappa.accepted, false);
  assert.ok((corruptedKappa.kappa ?? 1) < 0.9);

  // Degenerate all-pass labels yield undefined kappa and fail closed
  const degenerate = validateCalibration({
    ...full,
    pairs: full.pairs.map((p) => ({ ...p, humanPass: true, judgePass: true })),
  });
  assert.equal(degenerate.kappa, null);
  assert.equal(degenerate.accepted, false);

  // Duplicate pair IDs throw
  assert.throws(
    () => validateCalibration({ ...full, pairs: [...full.pairs.slice(0, 72), full.pairs[0]] }),
    /duplicate pair id/,
  );
});
