#!/usr/bin/env node
// siso-isolate-exec CLI: --probe | --tournament <spec.json> | --demo-merge-tree | --help
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord, parseJson, strings } from "../../contract/contract.api.ts";
import { probeMonty, probeWorkerd, runSpeculativeTournament, type PatchOverlay } from "../index.ts";

const USAGE = "usage: siso-isolate-exec [--probe | --tournament <spec.json> | --demo-merge-tree | --help]\n";

function probeGit(): Readonly<{ available: boolean; version: string | null }> {
  const v = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 3_000 });
  if (v.status !== 0) return { available: false, version: null };
  const h = spawnSync("git", ["merge-tree", "-h"], { encoding: "utf8", timeout: 3_000 });
  return { available: `${h.stdout ?? ""}${h.stderr ?? ""}`.includes("--write-tree"), version: (v.stdout ?? "").trim() };
}

function parseSpec(raw: unknown) {
  if (!isRecord(raw)) throw new Error("INVALID_SPEC");
  const repoRoot = typeof raw["repoRoot"] === "string" && raw["repoRoot"].trim() ? resolve(raw["repoRoot"]) : "";
  const baseRef = typeof raw["baseRef"] === "string" && raw["baseRef"].trim() ? raw["baseRef"] : "HEAD";
  if (!repoRoot || !Array.isArray(raw["candidates"]) || !raw["candidates"].length) throw new Error("INVALID_SPEC");
  const candidates: PatchOverlay[] = [];
  for (const x of raw["candidates"]) {
    if (!isRecord(x) || typeof x["id"] !== "string" || !x["id"].trim()) throw new Error("INVALID_SPEC: id");
    const writes: Record<string, string> = {};
    const entries = Object.entries(isRecord(x["writes"]) ? x["writes"] : {});
    for (const [k, v] of entries) {
      if (typeof v !== "string") throw new Error(`INVALID_SPEC: ${k}`);
      writes[k] = v;
    }
    const del = strings(x["deletes"]);
    candidates.push({ id: x["id"], writes, ...(del.length ? { deletes: del } : {}) });
  }
  return { repoRoot, baseRef, candidates };
}

async function runDemo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "siso-iso-"));
  try {
    function g(args: string[]): void {
      execFileSync("git", args, { cwd: dir, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } });
    }
    g(["init", "-b", "main"]);
    g(["config", "user.name", "s"]);
    g(["config", "user.email", "s@localhost.invalid"]);
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/a.ts"), "export const a=1;\n");
    writeFileSync(join(dir, "src/b.ts"), "export const b=1;\n");
    g(["add", "-A"]);
    g(["commit", "-m", "init"]);
    const candidates = [
      { id: "a-clean", writes: { "src/a.ts": "export const a=42;\n" } },
      { id: "b-clean", writes: { "src/b.ts": "export const b=99;\n" } },
      { id: "a-conflict", writes: { "src/a.ts": "export const a=777;\n" } },
      { id: "bad-s1", writes: { "src/c.ts": "BROKEN\n" } },
    ];
    const receipt = await runSpeculativeTournament({
      repoRoot: dir,
      candidates,
      evaluateStage1: async (o, v) => {
        const broken = Object.keys(o.writes).some((f) => (v.readFile(f) ?? "").includes("BROKEN"));
        if (broken) return { passed: false, score: 0, reason: "syntax" };
        return { passed: true, score: o.id === "a-conflict" ? 50 : 100, reason: "ok" };
      },
    });
    return JSON.stringify(receipt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const cmd = argv[0];
  if (cmd === undefined || cmd === "--help" || cmd === "-h") {
    process.stdout.write(USAGE);
    return cmd === undefined ? 2 : 0;
  }
  if (cmd === "--probe") {
    const out = {
      schema: "siso.isolate.probe/1",
      workerd: probeWorkerd(undefined, env),
      monty: probeMonty(env),
      gitMergeTree: probeGit(),
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  }
  if (cmd === "--demo-merge-tree") {
    process.stdout.write(`${await runDemo()}\n`);
    return 0;
  }
  if (cmd === "--tournament") {
    const arg = argv[1]?.trim();
    if (!arg || !existsSync(resolve(arg))) {
      process.stderr.write(`missing spec ${arg ?? ""}\n`);
      return 2;
    }
    try {
      const p = parseSpec(parseJson(readFileSync(resolve(arg), "utf8")));
      const rec = await runSpeculativeTournament({
        repoRoot: p.repoRoot,
        baseRef: p.baseRef,
        candidates: p.candidates,
        evaluateStage1: async (_o, v) => ({ passed: v.listFiles().length > 0, score: 100, reason: "ok" }),
      });
      process.stdout.write(`${JSON.stringify(rec)}\n`);
      return rec.ok ? 0 : 1;
    } catch (e) {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }
  process.stderr.write(`unknown ${cmd}\n${USAGE}`);
  return 2;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 2;
  }
}
