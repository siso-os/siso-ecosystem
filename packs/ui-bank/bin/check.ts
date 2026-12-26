import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { isScannable, scanSource, scanUniversal, type Finding } from "../packages/gate/check.api.ts";

const ignored = new Set(["node_modules", ".git", "dist", "build", ".next", ".out", "coverage", ".turbo"]);
export function check(dir: string, asJson: boolean, brand: boolean): number {
  const findings: Finding[] = [];
  let files = 0;
  function inspect(path: string): void {
    if (!isScannable(path)) return;
    files++;
    const file = relative(dir, path).split(sep).join("/") || basename(path);
    const source = readFileSync(path, "utf8");
    findings.push(...(brand ? scanSource(file, source).findings : scanUniversal(file, source)));
  }
  function visit(folder: string): void {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name)) visit(path);
      if (entry.isFile()) inspect(path);
    }
  }
  if (statSync(dir).isDirectory()) visit(dir);
  else inspect(dir);
  if (files === 0) {
    if (asJson) console.log(JSON.stringify({ files, findings, error: "no scannable UI files found" }));
    else console.error(`siso-ui-check: no scannable UI files found in ${dir}`);
    return 2;
  }
  if (asJson) console.log(JSON.stringify({ files, findings }));
  else {
    for (const f of findings) console.log(`${f.file}:${f.line} [${f.rule}] ${f.message} — ${f.suggest}`);
    console.log(`${files} file(s), ${findings.length} finding(s)`);
  }
  return findings.length ? 1 : 0;
}
