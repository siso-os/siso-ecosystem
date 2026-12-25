import { parseJson, isRecord, isList } from "../../packages/contract/index.ts";

type Choice = "A" | "B";
function choice(value: unknown): Choice {
  if (value === "A" || value === "B") return value;
  throw new Error("Expected A or B");
}
function metrics(pairs: { id: string; human: Choice; predicted: Choice }[]) {
  let tp = 0,
    fp = 0,
    fn = 0,
    tn = 0;
  const disagreements = [];
  for (const pair of pairs) {
    const { human, predicted } = pair;
    if (human !== predicted) disagreements.push(pair);
    if (human === "A") {
      if (predicted === "A") tp++;
      else fn++;
    } else if (predicted === "A") fp++;
    else tn++;
  }
  const n = pairs.length;
  const expected = (tp + fp) * (tp + fn) + (tn + fp) * (tn + fn);
  const ratio = (a: number, b: number) => (b === 0 ? null : a / b);
  return {
    tp,
    fp,
    fn,
    tn,
    kappa: ratio(n * (tp + tn) - expected, n * n - expected),
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    disagreements,
  };
}
export function score(text: string) {
  const deck = parseJson(text);
  if (
    !isRecord(deck) ||
    Object.keys(deck).length !== 2 ||
    !isList(deck["pairs"]) ||
    (deck["source"] !== "human" && deck["source"] !== "fixture")
  )
    throw new Error("Invalid deck");
  const seen = new Set<string>();
  const rows = deck["pairs"].map((row) => {
    if (!isRecord(row) || Object.keys(row).length !== 4)
      throw new Error("Invalid pair");
    const id = row["id"];
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id))
      throw new Error("Invalid or duplicate id");
    seen.add(id);
    return {
      id,
      human: choice(row["human"]),
      gate: choice(row["gate"]),
      crucible: choice(row["crucible"]),
    };
  });
  const human_verdicts = deck["source"] === "human" ? rows.length : 0;
  const compare = (key: "gate" | "crucible") =>
    metrics(rows.map((r) => ({ id: r.id, human: r.human, predicted: r[key] })));
  return {
    human_verdicts,
    status: human_verdicts < 20 ? "diagnostic-only" : "human-comparison",
    gate: compare("gate"),
    crucible: compare("crucible"),
  };
}
