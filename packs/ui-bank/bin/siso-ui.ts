#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { exportFiles, reactRuntime, registry, showcase } from "../packages/cli/index.ts";
import type { Example, Files } from "../packages/cli/index.ts";
import { parseJson } from "../packages/contract/index.ts";
import { isLookId, isPresetId, LOOK_IDS, PRESET_IDS } from "../packages/dna/index.ts";
import { check } from "./check.ts";
import { EXAMPLE_APPS } from "./build-examples.ts";

const help = `siso-ui list [--json]
siso-ui add <example> [--look <id>] [--out <dir>] [--format react|html|both]
siso-ui showcase [--out <dir>]
siso-ui check [path] [--json] [--siso-brand]
siso-ui registry [--out <dir>]`;
const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(path, "utf8");
const json = (path: string) => parseJson(read(path), path);

function example(name: string): Example {
  if (!EXAMPLE_APPS.includes(name)) throw new Error(`Unknown example: ${name}. Run siso-ui list.`);
  const dir = join(root, "examples", name);
  const data = join(dir, "data.json");
  const screens = readdirSync(join(dir, "screens")).filter(f => f.endsWith(".spec.json")).toSorted();
  return {
    name, edg: json(join(dir, "edg.json")), brand: json(join(dir, "brand.json")),
    screens: screens.map(f => json(join(dir, "screens", f))),
    ...(existsSync(data) ? { data: json(data) } : {}),
  };
}

// Check the whole batch before writing. A repeat install must never erase hand edits.
function write(out: string, files: Files): void {
  const pending = new Map<string, string>();
  for (const [name, content] of Object.entries(files)) {
    const target = resolve(out, name);
    if (!target.startsWith(out + sep)) throw new Error(`Unsafe output path: ${target}`);
    for (let dir = dirname(target); dir !== out; dir = dirname(dir)) {
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) {
        throw new Error(`Unsafe output path: ${target}`);
      }
    }
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (!existing) pending.set(target, content);
    else if (!existing.isFile() || read(target) !== content) throw new Error(`Refusing to overwrite ${target}. Choose another --out directory.`);
  }
  for (const [path, content] of pending) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { flag: "wx" });
    console.log(path);
  }
  if (!pending.size) console.log(`Already up to date: ${out}`);
}

function main(args: string[]): number {
  const [command, ...rest] = args;
  if (!command || command === "--help" || command === "-h") { console.log(help); return 0; }
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true,
    options: { "siso-brand": { type: "boolean" }, json: { type: "boolean" }, out: { type: "string" }, format: { type: "string" }, look: { type: "string" } },
  });
  const allow = command === "add" ? ["out", "format", "look"] : command === "check" ? ["json", "siso-brand"] : command === "list" ? ["json"] : ["out"];
  for (const key of Object.keys(values)) {
    if (!allow.includes(key)) throw new Error(`Unexpected --${key} for ${command}`);
  }
  const [target] = positionals;
  if (command === "check" ? positionals.length > 1 : positionals.length !== (command === "add" ? 1 : 0)) throw new Error(help);
  if (command === "list") {
    const text = `Examples\n  ${EXAMPLE_APPS.join("\n  ")}\nCore presets (${PRESET_IDS.length})\n  ${PRESET_IDS.join("\n  ")}`
      + `\nLooks (${LOOK_IDS.length})\n  ${LOOK_IDS.join("\n  ")}`;
    console.log(values.json ? JSON.stringify({ examples: EXAMPLE_APPS, looks: [...PRESET_IDS, ...LOOK_IDS] }) : text);
  } else if (command === "check") {
    return check(resolve(target ?? "."), values.json === true, values["siso-brand"] === true);
  } else if (command === "add" && target) {
    const format = values.format ?? "both";
    if (!["react", "html", "both"].includes(format)) throw new Error("Expected --format react|html|both");
    const look = values.look;
    const isKnownLook = (id: string): boolean => isPresetId(id) || isLookId(id);
    if (look !== undefined && !isKnownLook(look)) throw new Error(`Unknown look: ${look}. Run siso-ui list.`);
    const app = example(target);
    write(resolve(values.out ?? join("siso-ui", target)), exportFiles(app, format === "html" ? {} : reactRuntime(), format, look));
  } else if (command === "registry" || command === "showcase") {
    const apps = EXAMPLE_APPS.map(example);
    write(resolve(values.out ?? join("siso-ui", command)), command === "showcase"
      ? { "index.html": showcase(apps) } : registry(apps, reactRuntime()));
  } else throw new Error(help);
  return 0;
}

try { process.exitCode = main(process.argv.slice(2)); }
catch (error) {
  console.error(`siso-ui: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
