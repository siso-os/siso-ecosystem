#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { isList, isRecord, parseJson } from "../packages/contract/index.ts";
import { compileScreenToHtml, parseDataset, parseEdg, parseScreenSpec } from "../packages/compiler/index.ts";
import { compileDna, isLookId, isPresetId, lookSpec, parseBrandDna, presetSpec } from "../packages/dna/index.ts";
import { cull, renderRound, scoreRuns, swiss, THEMES, validateCalibration, variants, VIEWPORTS } from "../packages/crucible/index.ts";
import { runPages } from "./run-crucible.ts";

const [app, screen, votes, pairs] = process.argv.slice(2);
if (!app || !screen) throw new Error("Usage: node bin/ui-tournament.ts APP SCREEN.spec.json [votes.json] [pairs.json]");
const read = (path: string): unknown => parseJson(readFileSync(path, "utf8"), path);
const edg = parseEdg(read(join(app, "edg.json")));
const raw = read(screen);
const spec = parseScreenSpec(raw);
const rawBrand = read(join(app, "brand.json"));
const named = isRecord(rawBrand) ? rawBrand : {};
const base = isLookId(named["look"]) ? lookSpec(named["look"])
  : isPresetId(named["preset"]) ? presetSpec(named["preset"]) : parseBrandDna(rawBrand);
const dataPath = join(app, "data.json");
const data = existsSync(dataPath) ? parseDataset(read(dataPath), edg) : {};
const calibration = pairs ? validateCalibration(read(pairs)) : null;
if (calibration && !calibration.accepted) throw new Error("Judge calibration failed");
const history: string[][] = [];
const ballots = votes ? read(votes) : [];
if (!isList(ballots)) throw new Error("Expected an array of rounds");
for (const round of ballots) {
  if (!isList(round) || !round.every((id): id is string => typeof id === "string")) throw new Error("Expected ordered winners");
  history.push([...round]);
}

const out = join(".out", "tournament", spec.id);
const dir = join(out, "pages");
mkdirSync(dir, { recursive: true });
const candidates = variants(base);
const pages: Record<string, string> = {};
for (const { id, brand } of candidates) {
  const html = compileScreenToHtml(raw, edg, compileDna(brand), { data });
  pages[id] = html;
  writeFileSync(join(dir, id + ".html"), html);
}
// 300 page loads, shared by up to four Chromes. Only measured geometry is scored, so the order never changes the result.
const lanes = Math.min(4, availableParallelism());
const outcomes = await Promise.all(Array.from({ length: lanes }, (_, lane) => runPages(
  dir, candidates.filter((_v, i) => i % lanes === lane).map((v) => v.id + ".html"), join(out, "proof", String(lane + 1)))));
const runs = outcomes.flatMap((o) => o.runs);
const eligible = candidates.flatMap((v) => {
  const results = runs.filter((r) => r.page === v.id + ".html");
  const score = results.length === VIEWPORTS.length * THEMES.length ? scoreRuns(results) : null;
  return score === null ? [] : [{ ...v, score }];
});
const survivors = cull(eligible);
const bracket = swiss(survivors.map((v) => v.id), history);
const report = { screened: candidates.length, eligible: eligible.length, survivors, bracket, calibration };
writeFileSync(join(out, "bracket.json"), JSON.stringify(report, null, 2) + "\n");
if (bracket.matches.length) {
  writeFileSync(join(out, "round-" + bracket.round + ".html"), renderRound(bracket.matches, pages));
}
console.log(out, "eligible", eligible.length, "of", candidates.length, bracket);
