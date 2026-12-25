#!/usr/bin/env node
// siso-ui-bank MCP server (stdio, newline-delimited JSON-RPC 2.0) and CLI: a thin door over packages/mcp.
//   node bin/siso-ui-bank-mcp.ts                     # MCP server on stdin/stdout
//   node bin/siso-ui-bank-mcp.ts --query "invoice table" [--fields id,amount] [--max 2]
//   node bin/siso-ui-bank-mcp.ts --spec-template record-table [--entity invoice] [--fields name,amount]
//   node bin/siso-ui-bank-mcp.ts --validate <screen.spec.json> <edg.json>
//   node bin/siso-ui-bank-mcp.ts --log-gap '{"repoId":"...","screenIntent":"...","reason":"...","customLocWritten":120}'
//   node bin/siso-ui-bank-mcp.ts --stats
// The organ catalog is generated from the real organ registry.
// Gap log: <root>/.siso/ui-bank-gaps.jsonl, root = --root | $SISO_UI_BANK_ROOT | cwd. HMAC key: $SISO_UI_BANK_SEAL_KEY.
// stdout carries protocol only; diagnostics go to stderr.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseJson } from "../packages/contract/index.ts";
import { buildCatalog, callTool, handleMessage, RPC, specTemplate } from "../packages/mcp/index.ts";
import type { Deps } from "../packages/mcp/index.ts";

const isNotFound = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

export function makeDeps(root: string): Deps {
  const file = join(root, ".siso", "ui-bank-gaps.jsonl");
  const key = process.env["SISO_UI_BANK_SEAL_KEY"];
  return {
    catalog: buildCatalog(),
    readGapLog: () => readFile(file, "utf8").catch((error: unknown) => { if (isNotFound(error)) return ""; throw error; }),
    appendGapLine: async (line) => { await mkdir(dirname(file), { recursive: true }); await appendFile(file, line, "utf8"); },
    now: () => new Date().toISOString(),
    ...(key !== undefined && key !== "" ? { sealKey: key } : {}),
  };
}

export async function serve(deps: Deps, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    let message: unknown;
    try { message = parseJson(line); } catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: RPC.parse, message: "parse error" } })}\n`);
      continue;
    }
    const response = await handleMessage(message, deps);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  }
}

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const list = (value: string | undefined): string[] | undefined => (value ? value.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

async function cli(args: readonly string[]): Promise<number> {
  const root = resolve(flag(args, "--root") ?? process.env["SISO_UI_BANK_ROOT"] ?? process.cwd());
  const deps = makeDeps(root);
  const fields = list(flag(args, "--fields"));
  const run = async (name: string, toolArgs: Record<string, unknown>): Promise<number> => {
    const result = await callTool(name, toolArgs, deps);
    const body = result?.content[0]?.text ?? "{}";
    process.stdout.write(`${body}\n`);
    return result?.isError ? 1 : 0;
  };
  if (args.includes("--query")) {
    const max = flag(args, "--max");
    return run("ui_bank_query", { intent: flag(args, "--query") ?? "", ...(fields ? { entityFields: fields } : {}), ...(max ? {
      maxResults: Number(max) } : {}) });
  }
  if (args.includes("--spec-template")) {
    const spec = specTemplate(deps.catalog, flag(args, "--spec-template") ?? "", flag(args, "--entity") ?? "record", fields);
    process.stdout.write(`${JSON.stringify(spec ?? { error: "unknown organ" })}\n`);
    return spec ? 0 : 1;
  }
  if (args.includes("--validate")) {
    const i = args.indexOf("--validate");
    const specPath = args[i + 1];
    const entityPath = args[i + 2];
    if (specPath === undefined || entityPath === undefined) { process.stderr.write("usage: --validate <screen.spec.json> <edg.json>\n"); return 2; }
    const spec = parseJson(await readFile(specPath, "utf8"), specPath);
    const edg = parseJson(await readFile(entityPath, "utf8"), entityPath);
    return run("ui_bank_validate_spec", { screenSpec: spec, edg });
  }
  if (args.includes("--log-gap")) {
    const raw = flag(args, "--log-gap") ?? "";
    let parsed: unknown;
    try { parsed = parseJson(raw); } catch { process.stderr.write("--log-gap expects a JSON object\n"); return 2; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) { process.stderr.write("--log-gap expects a JSON object\n"); return 2; }
    return run("ui_bank_log_gap", Object.fromEntries(Object.entries(parsed)));
  }
  if (args.includes("--stats")) return run("ui_bank_stats", {});
  await serve(deps);
  return 0;
}

if (import.meta.main === true) {
  try {
    process.exitCode = await cli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`siso-ui-bank-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
