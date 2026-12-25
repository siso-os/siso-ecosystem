// Compiles every app under examples/ into .out/examples/<app>/ (HTML pages + React modules).
// Usage: node bin/build-examples.ts [app...]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "../packages/contract/index.ts";
import { compileApp } from "../packages/compiler/index.ts";
import type { CompiledApp } from "../packages/compiler/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMPLES = join(ROOT, "examples");

const read = (path: string): unknown => parseJson(readFileSync(path, "utf8"), path);

/** Reads one example app's JSON sources and compiles it in memory. */
export function loadExample(app: string, live = false): CompiledApp {
  const dir = join(EXAMPLES, app);
  const screens = readdirSync(join(dir, "screens")).filter((f) => f.endsWith(".spec.json")).toSorted().map((f) => read(join(dir, "screens", f)));
  const files = readdirSync(dir);
  return compileApp({
    edg: read(join(dir, "edg.json")),
    brand: read(join(dir, "brand.json")),
    screens,
    live,
    ...(files.includes("data.json") ? { data: read(join(dir, "data.json")) } : {}),
  });
}

export const EXAMPLE_APPS: readonly string[] = readdirSync(EXAMPLES, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).toSorted();

if (import.meta.main === true) {
  const wanted = process.argv.slice(2);
  for (const app of wanted.length > 0 ? wanted : EXAMPLE_APPS) {
    const out = join(ROOT, ".out", "examples", app);
    mkdirSync(out, { recursive: true });
    const compiled = loadExample(app, true);
    for (const [name, text] of Object.entries(compiled.files)) writeFileSync(join(out, name), text);
    process.stdout.write(`${app}: ${Object.keys(compiled.files).length} files (${compiled.dna.id}) -> ${out}\n`);
  }
}
