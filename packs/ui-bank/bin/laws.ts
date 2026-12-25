// Lexical law checker for this repo (zero deps). Each finding prints `file:line [LAW] issue`.
// Usage: node bin/laws.ts   (exit 1 on any finding). SISO_OSS_DENY_FILE=<file> adds a private term list.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type LawId = "no-any" | "no-non-null" | "no-focus-skip" | "no-sleep" | "pure-core" | "door-import" | "float-money" | "boot-bytes" |
  "no-runtime-deps" | "no-secret" | "deny-term" | "blob-size" | "no-suppression";

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly law: LawId;
  readonly issue: string;
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", ".out", "scratch"]);
const TEXT_EXT = /\.(ts|tsx|json|md|js|mjs)$/;

/** Blanks string and template contents and comments so lexical rules see only code. Keeps line breaks. */
export function codeOnly(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? "", n = src[i + 1] ?? "";
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") { out += " "; i++; } continue; }
    if (c === "/" && n === "*") { while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { out += src[i] === "\n" ? "\n" : " "; i++;
      } out += "  "; i += 2; continue; }
    if (c === '"' || c === "'" || c === "`") {
      out += c; i++;
      while (i < src.length && src[i] !== c) {
        if (c !== "`" && src[i] === "\n") break;
        if (src[i] === "\\") { out += "  "; i += 2; continue; }
        out += src[i] === "\n" ? "\n" : " "; i++;
      }
      if (src[i] === c) { out += c; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

const RULES: readonly { law: LawId; re: RegExp; issue: string; applies: (file: string) => boolean; raw?: boolean }[] = [
  { law: "no-any", re: /(:\s*any\b|\bas\s+any\b|<any>|\bany\[\])/, issue: "`any` is banned; use unknown and narrow", applies: (f) => /\.tsx?$/.test(f) },
  { law: "no-non-null", re: /[\w)\]]!(?=[.)\];,[]|\s*$)/, issue: "non-null `!` is banned; narrow with a check", applies: (f) => /\.tsx?$/.test(f) },
  { law: "no-suppression", re: /@ts-(ignore|nocheck|expect-error)|eslint-disable|oxlint-disable/, issue: "suppressions are banned", applies: (f) =>
    /\.tsx?$/.test(f), raw: true },
  { law: "no-focus-skip", re: /\b(it|test|describe)\.(only|skip|todo)\b|\{\s*(only|skip|todo)\s*:\s*true/, issue: ".only/.skip/.todo are banned",
    applies: (f) => f.startsWith("test/") },
  { law: "no-sleep", re: /\b(setTimeout|setInterval|sleep)\s*\(/, issue: "fixed sleeps are banned in tests", applies: (f) => f.startsWith("test/") },
  { law: "pure-core", re: /Date\.now\(|new Date\(|Math\.random\(|performance\.now\(|\bcrypto\.|\bprocess\.|\bfetch\(|\brequire\(/,
    issue: "*.core.ts must be pure (no clock, randomness or I/O)", applies: (f) => f.endsWith(".core.ts") },
  { law: "pure-core", re:
    /^\s*(import|export)\b.*\bfrom\s+["']node:/, issue: "*.core.ts must not import Node I/O modules", applies: (f) => f.endsWith(".core.ts"), raw: true },
  { law: "float-money", re: /\bparseFloat\(|\.toFixed\(|Math\.round\([^)]*(amount|price|total|money|minor)/i,
    issue: "money math must stay integer minor units", applies: (f) => /^packages\/(contract|organs|compiler)\//.test(f) },
];

const SECRET =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}|\bghp_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[bpa]-[A-Za-z0-9-]{10,})/;

/** Import specifiers that cross a package boundary must land on its door. */
function doorFindings(file: string, src: string): Finding[] {
  const out: Finding[] = [];
  const lines = src.split("\n");
  const fromPkg = /^packages\/([^/]+)\//.exec(file)?.[1] ?? null;
  for (const [i, line] of lines.entries()) {
    const m = /^\s*(?:import|export)\b.*\bfrom\s+"(\.{1,2}\/[^"]+)"/.exec(line);
    const spec = m?.[1];
    if (spec === undefined) continue;
    const target = join(file, "..", spec).split(sep).join("/");
    const toPkg = /^packages\/([^/]+)\//.exec(target)?.[1] ?? null;
    if (toPkg === null || toPkg === fromPkg) continue;
    if (!/\/packages\/[^/]+\/index\.ts$|\.api\.ts$/.test(`/${target}`)) out.push({ file, line: i + 1, law: "door-import", issue: `import ${
      spec} crosses into packages/${toPkg} without its door (index.ts)` });
  }
  return out;
}

/** Checks one file's text. Exported so tests can plant violations. */
export function checkSource(file: string, src: string, denyTerms: readonly string[] = []): Finding[] {
  const out: Finding[] = [];
  const code = codeOnly(src).split("\n");
  const raw = src.split("\n");
  if (/\.tsx?$/.test(file)) {
    for (const rule of RULES) {
      if (!rule.applies(file)) continue;
      for (const [i, line] of (rule.raw === true ? raw : code).entries()) {
        if (rule.re.test(line)) out.push({ file, line: i + 1, law: rule.law, issue: rule.issue });
      }
    }
    out.push(...doorFindings(file, src));
  }
  for (const [i, line] of raw.entries()) {
    if (SECRET.test(line)) out.push({ file, line: i + 1, law: "no-secret", issue: "looks like a credential" });
    for (const term of denyTerms) if (term !== "" && line.toLowerCase().includes(term.toLowerCase())) out.push({ file, line: i + 1, law: "deny-term",
      issue: "private term from the deny list" });
  }
  return out;
}

export function repoFiles(root: string = ROOT): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(root, p).split(sep).join("/"));
    }
  };
  walk(root);
  return out.toSorted();
}

export function checkRepo(root: string = ROOT, denyTerms: readonly string[] = []): Finding[] {
  const out: Finding[] = [];
  for (const file of repoFiles(root)) {
    const abs = join(root, file);
    if (statSync(abs).size > 256 * 1024) out.push({ file, line: 0, law: "blob-size", issue: "file over 256 KiB" });
    // Check source samples under the same rules as the files restored by the gate tests.
    const sourceFile = file.startsWith("packages/gate/fixtures/") ? file.replace(/\.txt$/, "") : file;
    if (!TEXT_EXT.test(sourceFile)) continue;
    if (file === "bin/laws.ts") continue; // holds the patterns it searches for
    for (const finding of checkSource(sourceFile, readFileSync(abs, "utf8"), denyTerms)) out.push({ ...finding, file });
  }
  const agents = readFileSync(join(root, "AGENTS.md"));
  if (agents.byteLength > 3072) out.push({ file: "AGENTS.md", line: 0, law: "boot-bytes", issue: `AGENTS.md is ${agents.byteLength} bytes (limit 3,072)` });
  const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (typeof pkg === "object" && pkg !== null && "dependencies" in pkg) {
    const deps = pkg.dependencies;
    if (typeof deps === "object" && deps !== null && Object.keys(deps).length > 0) out.push({ file: "package.json", line: 0, law: "no-runtime-deps",
      issue: "runtime dependencies are banned" });
  }
  return out;
}

export function denyTermsFromEnv(): string[] {
  const path = process.env["SISO_OSS_DENY_FILE"];
  if (path === undefined || path === "") return [];
  return readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
}

if (import.meta.main === true) {
  const findings = checkRepo(ROOT, denyTermsFromEnv());
  for (const f of findings) process.stdout.write(`${f.file}:${f.line} [${f.law}] ${f.issue}\n`);
  process.stdout.write(`laws: ${repoFiles().length} files checked, ${findings.length} finding(s)\n`);
  process.exitCode = findings.length === 0 ? 0 : 1;
}
