import { escapeHtml, isList, isRecord } from "../contract/index.ts";
import { DENSITIES, ELEVATIONS, POLARITIES, RADII, SCALE_RATIOS, presetSpec } from "../dna/core/dna.api.ts";
import type { BrandDnaSpec } from "../dna/index.ts";
import type { JudgedRun } from "./crucible.core.ts";

export type Variant = { id: string; brand: BrandDnaSpec };
export type Entry = Variant & { score: number };
export type Match = readonly [string, string];

/** A coprime stride through the full 216-cell product, without random sampling or duplicate phenotypes. */
export function variants(base: BrandDnaSpec): Variant[] {
  const grid: BrandDnaSpec[] = [];
  for (const polarity of POLARITIES) {
    const seeds = polarity === base.polarity ? base.seeds : presetSpec(polarity === "dark" ? "obsidian-studio" : "clinical-grid").seeds;
    for (const density of DENSITIES) for (const radius of RADII) for (const elevation of ELEVATIONS) for (const ratio of SCALE_RATIOS) {
      grid.push({ ...base, polarity, seeds, density, radius, elevation, typeScale: { ...base.typeScale, ratio } });
    }
  }
  return Array.from({ length: 50 }, (_, i) => {
    const brand = grid[i * 47 % grid.length];
    if (!brand) throw new Error("Incomplete variant grid");
    return { id: "v" + String(i + 1).padStart(2, "0"), brand };
  });
}

/** Hard defects disqualify. Rank survivors on measured geometry only, never timing or screenshot hashes. */
export function scoreRuns(runs: readonly JudgedRun[]): number | null {
  if (!runs.length || runs.some((r) => !r.pass)) return null;
  let penalty = 0;
  for (const { metrics: m } of runs) {
    if (m.verticalRails === undefined || m.inkRatio === undefined || m.quadrantBalance === undefined ||
        m.apcaFailures !== 0 || m.tabularFailures !== 0 || m.copyFailures !== 0) return null;
    const ink = Math.max(0, 0.08 - m.inkRatio, m.inkRatio - 0.55);
    const quadrantRatio = m.quadrantBalance;
    const excess = Math.max(0, quadrantRatio - 3.5);
    penalty += 10 * m.verticalRails + Math.round(1000 * ink) + Math.round(10 * excess);
  }
  return 10000 - Math.round(penalty / runs.length);
}

/** Archive the best in each polarity × density × corner niche. Refill from runners-up if needed. */
export function cull(entries: readonly Entry[]): Entry[] {
  const ranked = entries.toSorted((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  if (new Set(entries.map((v) => v.id)).size !== entries.length || entries.some((v) => !Number.isFinite(v.score))) throw new Error("Invalid entries");
  if (entries.length < 8) throw new Error("Fewer than eight eligible variants");
  const elites = new Map<string, Entry>();
  for (const entry of ranked) {
    const { polarity, density, radius } = entry.brand;
    const rad = typeof radius === "string" ? radius : `${radius.control}:${radius.card}`;
    const cell = [polarity, density, rad].join("/");
    if (!elites.has(cell)) elites.set(cell, entry);
  }
  const winners = new Set(elites.values());
  return [...winners, ...ranked.filter((v) => !winners.has(v))].slice(0, 8);
}

/** Replay complete rounds of ordered winners. Minimise score gaps globally, with no rematches or byes. */
export function swiss(ids: readonly string[], history: readonly (readonly string[])[] = []) {
  if (ids.length !== 8 || new Set(ids).size !== 8 || history.length > 3) throw new Error("Expected eight distinct candidates and up to three rounds");
  const wins = new Map(ids.map((id) => [id, 0]));
  const played: Match[] = [];
  const score = (id: string): number => wins.get(id) ?? 0;
  function pair(remaining: readonly string[]): { cost: number; matches: Match[] } | null {
    const [a, ...rest] = remaining;
    if (a === undefined) return { cost: 0, matches: [] };
    let best: { cost: number; matches: Match[] } | null = null;
    for (const b of rest) {
      if (played.some((m) => m.includes(a) && m.includes(b))) continue;
      const tail = pair(rest.filter((x) => x !== b));
      if (!tail) continue;
      const cost = tail.cost + (score(a) - score(b)) ** 2;
      if (!best || cost < best.cost) best = { cost, matches: [[a, b], ...tail.matches] };
    }
    return best;
  }
  const standings = (): string[] => ids.toSorted((a, b) => score(b) - score(a));
  const next = (): Match[] => {
    const result = pair(standings());
    if (!result) throw new Error("No Swiss pairing");
    return result.matches;
  };
  for (const winners of history) {
    const matches = next();
    if (winners.length !== matches.length) throw new Error("Incomplete round");
    for (const [i, match] of matches.entries()) {
      const winner = winners[i];
      if (!winner || !match.includes(winner)) throw new Error("Winner outside pairing");
      wins.set(winner, score(winner) + 1);
      played.push(match);
    }
  }
  return { round: history.length + 1, matches: history.length === 3 ? [] : next(), standings: standings().map((id) => ({ id, wins: score(id) })) };
}

/** siso-judge-calibrate PairsFile. Compare exact rational kappa to 9/10 before presentation rounding. */
export function validateCalibration(input: unknown) {
  if (!isRecord(input) || typeof input["judgeModel"] !== "string" || !input["judgeModel"].trim() ||
      typeof input["promptHash"] !== "string" || !input["promptHash"].trim() ||
        !isList(input["pairs"])) throw new Error("Missing judgeModel, promptHash or pairs");
  let calibrationMode = "human-direct";
  if ("calibrationMode" in input) {
    if (typeof input["calibrationMode"] !== "string" || !input["calibrationMode"].trim()) throw new Error("Invalid calibrationMode");
    calibrationMode = input["calibrationMode"].trim();
  }
  const ids = new Set<string>();
  let human = 0n, judge = 0n, agree = 0n;
  for (const pair of input["pairs"]) {
    if (!isRecord(pair) || typeof pair["humanPass"] !== "boolean" || typeof pair["judgePass"] !== "boolean" ||
        ("judgeRun2Pass" in pair && typeof pair["judgeRun2Pass"] !== "boolean")) throw new Error("Invalid human/judge pair");
    if ("id" in pair) {
      const id = pair["id"];
      if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error("Invalid or duplicate pair id");
      ids.add(id);
    }
    if (pair["humanPass"]) human++;
    if (pair["judgePass"]) judge++;
    if (pair["humanPass"] === pair["judgePass"]) agree++;
  }
  const n = BigInt(input["pairs"].length);
  const expected = human * judge + (n - human) * (n - judge);
  const numerator = n * agree - expected, denominator = n * n - expected;
  return {
    judgeModel: input["judgeModel"], promptHash: input["promptHash"], calibrationMode, n: Number(n),
    kappa: denominator === 0n ? null : Number(numerator) / Number(denominator),
    fraction: [String(numerator), String(denominator)],
    accepted: n >= 73n && denominator > 0n && numerator * 10n >= denominator * 9n,
  };
}

/** Self-contained, no JS or external assets. The viewer can expose only one sandboxed preview at a time. */
export function renderRound(matches: readonly Match[], pages: Readonly<Record<string, string>>): string {
  const frames = matches.flatMap((match, i) => match.map((id, j) => {
    const html = pages[id];
    if (!html) throw new Error("Missing candidate page");
    const label = "Pair " + (i + 1) + (j ? " B" : " A");
    return '<input type="radio" name="view" id="v' + i + j + '"' + (i + j === 0 ? " checked" : "") +
      '><label for="v' + i + j + '">' + label + '</label><iframe sandbox title="' + label + '" srcdoc="' + escapeHtml(html) + '"></iframe>';
  }));
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Cold Living</title><style>body{font:16px system-ui;margin:1rem}label{padding:.4rem;cursor:pointer}input:checked+label{font-weight:700}' +
    'iframe{display:none;position:absolute;inset:100% 0 auto;width:100%;height:80vh;border:0}main{position:relative;line-height:2.4}input:' +
      'checked+label+iframe{display:block}</style>' +
    '<main>Review each screen alone before choosing a winner.<br>' + frames.join("\n") + '</main></html>\n';
}

/** Runs `pages` on `lanes` browsers at once, page i on lane i % lanes (numbered from 1), and gives back every lane's runs in one list.
 *  Each page is run exactly once; only measured geometry is scored, so the order never changes the result. */
export async function shareRuns<R>(pages: readonly string[], lanes: number, run: (share: string[], lane: number) => Promise<{ runs: R[] }>): Promise<R[]> {
  const width = Math.max(1, Math.min(Math.floor(lanes) || 1, 64));
  const shares = Array.from({ length: width }, (_, n) => pages.filter((_p, i) => i % width === n));
  const out: R[][] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    const i = next;
    next += 1;
    if (failed || i >= shares.length) return;
    try {
      out[i] = (await run(shares[i] ?? [], i + 1)).runs;
    } catch (error) {
      failed = true;
      throw error;
    }
    return worker();
  };
  await Promise.all(Array.from({ length: Math.min(width, shares.length) }, () => worker()));
  return out.flat();
}
