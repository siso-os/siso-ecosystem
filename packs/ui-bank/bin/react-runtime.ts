import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ORGAN_IDS } from "../packages/organs/index.ts";
import type { Files } from "../packages/cli/index.ts";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(path, "utf8");

// Ship editable pure TypeScript, without the bank's HTML renderers, CLI or private package imports.
export function reactRuntime(): Files {
  const files: Files = { "runtime/LICENSE": read(join(root, "LICENSE")) };
  const copy = (path: string) => {
    const source = read(join(root, "packages", path));
    files[`runtime/${path}`] = source.replace(/(from "\.[^"]+)\.ts"/g, '$1"');
  };
  for (const file of readdirSync(join(root, "packages/contract")).toSorted()) {
    if (file === "index.ts" || file.endsWith(".core.ts")) copy(`contract/${file}`);
  }
  copy("organs/shared.core.ts");
  const exports = ['export * from "./shared.core";'];
  for (const id of ORGAN_IDS) {
    for (const file of readdirSync(join(root, "packages/organs", id)).toSorted()) {
      if (!file.endsWith(".core.ts") || file === "render.core.ts") continue;
      copy(`organs/${id}/${file}`);
      exports.push(`export * from "./${id}/${file.slice(0, -3)}";`);
    }
  }
  files["runtime/organs/index.ts"] = exports.join("\n") + "\n";
  return files;
}
