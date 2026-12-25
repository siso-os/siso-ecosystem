#!/usr/bin/env node
// siso-ui-gate: thin door over packages/gate. Runs the anti-rewrite gate (UIB-01..31) over files and directories.
//   node bin/siso-ui-gate.ts <path...> [--json] [--dry-run] [--repo-id <id>] [--emit-gaps <root>] [--theme light|dark] | --schema | --self-test
// Exit 0 = clean, 1 = findings, 2 = usage error. With --emit-gaps, every signed escape hatch is appended as a
// sealed GapReceipt to <root>/.siso/ui-bank-gaps.jsonl (seal key: $SISO_UI_BANK_SEAL_KEY).
import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { makeGapReceipt } from "../packages/shared/index.ts";
import { UI_GATE_CAST_SCHEMA, checkBatchTemplates, isScannable, runGateSelfTest, scanSource } from "../packages/gate/index.ts";
import type { ScanResult } from "../packages/gate/index.ts";
import { isTheme } from "../packages/crucible/index.ts";
import type { Theme } from "../packages/crucible/index.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".out", "coverage", ".turbo"]);

async function collect(path: string, out: string[]): Promise<void> {
  const info = await stat(path);
  if (info.isFile()) { if (isScannable(path)) out.push(path); return; }
  if (!info.isDirectory()) return;
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    await collect(join(path, entry.name), out);
  }
}

export async function runGate(paths: readonly string[], repoId: string, cwd: string): Promise<ScanResult[]> {
  const files: string[] = [];
  for (const p of paths) await collect(resolve(cwd, p), files);
  const loaded: { file: string; source: string }[] = [];
  const results: ScanResult[] = [];
  for (const file of files) {
    const rel = relative(cwd, file) || file;
    const source = await readFile(file, "utf8");
    loaded.push({ file: rel, source });
    results.push(scanSource(rel, source, repoId));
  }
  const batchFindings = checkBatchTemplates(loaded);
  if (batchFindings.length > 0) {
    const byFile = new Map(results.map((r) => [r.file, r]));
    for (const f of batchFindings) {
      const target = byFile.get(f.file);
      if (target) target.findings.push(f);
    }
  }
  return results;
}

async function main(args: readonly string[]): Promise<number> {
  if (args.includes("--schema")) {
    process.stdout.write(`${JSON.stringify(UI_GATE_CAST_SCHEMA)}\n`);
    return 0;
  }
  if (args.includes("--self-test")) {
    const report = runGateSelfTest();
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return report.exitCode;
  }
  const value = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const taken = new Set(["--repo-id", "--emit-gaps", "--theme"].flatMap((f) => { const i = args.indexOf(f); return i >= 0 ? [i, i + 1] : []; }));
  const paths = args.filter((a, i) => !taken.has(i) && !a.startsWith("--"));
  const rawTheme = args.includes("--theme") ? value("--theme") : undefined;
  let theme: Theme | undefined;
  if (args.includes("--theme")) {
    if (!isTheme(rawTheme)) {
      process.stderr.write(`siso-ui-gate: invalid --theme "${rawTheme ?? ""}" (expected light or dark)\n`);
      return 2;
    }
    theme = rawTheme;
  }
  if (paths.length === 0) { process.stderr.write(
    "usage: siso-ui-gate <path...> [--json] [--dry-run] [--repo-id id] [--emit-gaps root] [--theme light|dark] | --schema | --self-test\n"); return 2; }
  const dryRun = args.includes("--dry-run");
  const repoId = value("--repo-id") ?? "local";
  const results = await runGate(paths, repoId, process.cwd());
  const findings = results.flatMap((r) => r.findings);
  const exceptions = results.flatMap((r) => r.exceptions);
  const emitRoot = value("--emit-gaps");
  if (emitRoot && !dryRun) {
    const key = process.env["SISO_UI_BANK_SEAL_KEY"];
    const lines = results.flatMap((r) => r.gapInputs).map((g) => `${JSON.stringify(makeGapReceipt(g, "gate", new Date().toISOString(), key))}\n`);
    if (lines.length > 0) {
      await mkdir(join(emitRoot, ".siso"), { recursive: true });
      await appendFile(join(emitRoot, ".siso", "ui-bank-gaps.jsonl"), lines.join(""), "utf8");
    }
  }
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ files: results.length, ...(dryRun ? { dryRun: true } : {}), ...(theme ? { theme } : {}), findings,
      exceptions: exceptions.map((e) => ({ gapId: e.gapId, line: e.line, rules: e.suppressed.map((f) => f.rule) })) })}\n`);
  } else {
    for (const f of findings) process.stdout.write(`${f.file}:${f.line}  ${f.rule}  ${f.message} -> ${f.suggest}\n`);
    process.stdout.write(`siso-ui-gate: ${results.length} file(s) (${results.filter((r) => r.sealed).length} sealed bank module(s))${
      theme ? ` [theme=${theme}]` : ""}, ${findings.length} finding(s), ${exceptions.length} signed exception(s)\n`);
  }
  return findings.length > 0 ? 1 : 0;
}

if (import.meta.main === true) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`siso-ui-gate: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
