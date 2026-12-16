#!/usr/bin/env node
// siso-radar-rd-lab: People Graph -> Radar ingestor, Flywheel radar.json bridge, and fail-closed PR bundles.
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord, readJsonFile } from "../../contract/contract.api.ts";
import { parseGraph, simulateDigitalTwin } from "../../edg/index.ts";
import { evaluateSkillTournament, type TournamentRunner } from "../../evolve/index.ts";
import type { Sink } from "../src/cli.ts";
import { buildFlywheelRadarJson, buildPrBundles } from "../src/flywheel-bridge.ts";
import { ingestPeopleGraph } from "../src/people-graph-ingest.ts";
import { loadRadar } from "../src/registry.ts";

type Twin = Parameters<typeof simulateDigitalTwin>;
type Tour = Parameters<typeof evaluateSkillTournament>;
interface TwinIn {
  spec?: unknown;
  seeds?: Twin[1];
  txs?: Twin[2];
  options?: Twin[3];
}
interface TourIn {
  baseline?: Tour[0];
  candidates?: Tour[1];
  tasks?: Tour[2];
  canaries?: Tour[3];
  results?: Record<string, { passed: boolean; caught: boolean; tokens: number; detail?: string }>;
  options?: Partial<Tour[5]>;
}

const USAGE = [
  "usage: siso-radar-rd-lab --ingest --people-graph <DIR> [--limit N] | --flywheel-json [--radar-dir DIR] |",
  "  --pr-bundles [--radar-dir DIR] | --twin-sim <FILE.json> | --skill-tournament <FILE.json> | --help",
].join("\n");

export function main(argv: readonly string[], stdout: Sink = process.stdout, stderr: Sink = process.stderr): number {
  const fail = (msg: string): number => {
    stderr.write(`siso-radar-rd-lab: ${msg}\n`);
    return 2;
  };
  try {
    const p = parseArgs({
      args: [...argv],
      options: {
        ingest: { type: "boolean" },
        "flywheel-json": { type: "boolean" },
        "pr-bundles": { type: "boolean" },
        "twin-sim": { type: "string" },
        "skill-tournament": { type: "string" },
        help: { type: "boolean" },
        "people-graph": { type: "string" },
        limit: { type: "string" },
        "radar-dir": { type: "string" },
        "physics-breakers": { type: "string" },
        "impossible-goals": { type: "string" },
        "ttl-days": { type: "string" },
        now: { type: "string" },
      },
    }).values;
    if (p.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const file = p["twin-sim"] ?? p["skill-tournament"];
    const modes = [p.ingest, p["flywheel-json"], p["pr-bundles"], file !== undefined].filter(Boolean).length;
    if (modes !== 1 || (p["twin-sim"] !== undefined && p["skill-tournament"] !== undefined))
      return fail(`pass one mode. ${USAGE}`);
    const nowIso = p.now ?? new Date().toISOString();
    if (Number.isNaN(Date.parse(nowIso))) return fail(`invalid --now: ${nowIso}`);
    if (file !== undefined) {
      const raw: unknown = readJsonFile(resolve(file));
      const j = (isRecord(raw) ? raw : {}) as TwinIn & TourIn;
      if (p["twin-sim"] !== undefined) {
        stdout.write(
          `${JSON.stringify(simulateDigitalTwin(parseGraph(j["spec"]), j["seeds"] ?? [], j["txs"] ?? [], { nowIso, ...j["options"] }), null, 2)}\n`,
        );
        return 0;
      }
      // Replay runner: recorded pass/caught outcomes keyed "variantId|taskId" (file-driven, no live model calls).
      if (j["baseline"] === undefined) return fail("--skill-tournament file needs a baseline");
      const rec = (k: string) =>
        j["results"]?.[k] ?? { passed: false, caught: false, tokens: 0, detail: "no recorded result" };
      const runner: TournamentRunner = {
        runTask: (v, t) => rec(`${v.id}|${t.id}`),
        runCanary: (v, c) => rec(`${v.id}|${c.id}`),
      };
      const rep = evaluateSkillTournament(
        j["baseline"],
        j["candidates"] ?? [],
        j["tasks"] ?? [],
        j["canaries"] ?? [],
        runner,
        {
          nowIso,
          ...j["options"],
        },
      );
      stdout.write(`${JSON.stringify(rep, null, 2)}\n`);
      return 0;
    }
    const radarDir = resolve(p["radar-dir"] ?? join(import.meta.dirname, "..")),
      root = resolve(import.meta.dirname, "../../..");
    if (p.ingest) {
      if (!p["people-graph"]) return fail("--ingest requires --people-graph <DIR>");
      const limit = p.limit !== undefined ? Number(p.limit) : 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return fail("--limit must be 1..200");
      stdout.write(
        `${JSON.stringify(
          ingestPeopleGraph({
            peopleGraphDir: resolve(p["people-graph"]),
            radarDir,
            limit,
            nowIso,
            physicsBreakersPath: resolve(p["physics-breakers"] ?? join(root, "corpus/infra/oss-physics-breakers.json")),
            impossibleGoalsPath: resolve(p["impossible-goals"] ?? join(root, "IMPOSSIBLE-GOALS.json")),
          }),
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    const radar = loadRadar(radarDir);
    if (p["flywheel-json"]) {
      const ttl = p["ttl-days"] !== undefined ? Number(p["ttl-days"]) : 30;
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 365) return fail("--ttl-days must be 1..365");
      stdout.write(`${JSON.stringify(buildFlywheelRadarJson(radar, nowIso, ttl), null, 2)}\n`);
      return 0;
    }
    stdout.write(`${JSON.stringify(buildPrBundles(radar, nowIso), null, 2)}\n`);
    return 0;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  process.exitCode = main(process.argv.slice(2));
