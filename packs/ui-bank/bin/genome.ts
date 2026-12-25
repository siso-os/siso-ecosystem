// Genome CLI: verify or (re)lock an app genome directory. Exit 0 = every genome ok, 1 = issues, 2 = usage.
// Usage: node bin/genome.ts check [dir...]   (default: every examples/* app)
//        node bin/genome.ts lock <dir...>     (writes <dir>/genome.lock from the current files)
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkGenome, lockGenome } from "../packages/genome/index.ts";
import type { GenomeFiles, GenomeReport } from "../packages/genome/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Reads every file of a genome directory (recursively) as path -> text. */
export function readGenome(dir: string): GenomeFiles {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (statSync(p).size <= 1024 * 1024) out[relative(dir, p).split(sep).join("/")] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

export const exampleDirs = (): string[] => readdirSync(join(ROOT, "examples"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(ROOT,
  "examples", d.name)).toSorted();

export function describeReport(dir: string, r: GenomeReport): string {
  const blockTag = r.blocks.length > 0 ? ` blocks=${r.blocks.length}` : "";
  const head = `${r.ok ? "OK  " : "FAIL"} ${relative(ROOT, dir) || dir}  mode=${r.mode ?? "?"} dna=${r.dna ?? "?"} screens=${r.screens.length}${
    blockTag} digest=${r.digest.slice(0, 16)}`;
  const screens = r.screens.map((s) => `     ${s.id.padEnd(14)} ${s.organ.padEnd(21)} module=${s.module.padEnd(10)} claim=${s.claim.padEnd(11)} class=${
    s.class.padEnd(11)} escape=${(s.escapeBp / 100).toFixed(2)}%`);
  return [head, ...screens, ...r.issues.map((i) => `     - [${i.code}] ${i.path}: ${i.message}`)].join("\n");
}

if (import.meta.main === true) {
  const [cmd, ...rest] = process.argv.slice(2);
  const dirs = rest.length > 0 ? rest.map((d) => join(process.cwd(), d)) : exampleDirs();
  if (cmd === "lock" && rest.length > 0) {
    for (const d of dirs) { writeFileSync(join(d, "genome.lock"), lockGenome(readGenome(d))); process.stdout.write(`locked ${relative(ROOT, d)}\n`); }
  } else if (cmd === "check") {
    let bad = 0;
    for (const d of dirs) { const r = checkGenome(readGenome(d)); if (!r.ok) bad++; process.stdout.write(`${describeReport(d, r)}\n`); }
    process.stdout.write(`genome: ${dirs.length - bad}/${dirs.length} ok\n`);
    process.exitCode = bad === 0 ? 0 : 1;
  } else {
    process.stderr.write("usage: node bin/genome.ts check [dir...] | lock <dir...>\n");
    process.exitCode = 2;
  }
}
