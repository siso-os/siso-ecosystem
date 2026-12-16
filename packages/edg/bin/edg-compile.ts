#!/usr/bin/env node
// edg-compile <graph.edg.json> [--out DIR] [--check]
//   --check   static lattice proof only (no files)
//   default   compile, write schema.sql / policies.sql / handler.ts / proof.json, then re-verify from disk
// Exit 0 = proven; 1 = refused (counterexamples on stderr); 2 = usage.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkSpec, compile, EdgRefusal, formatCounterexample, verifyEmitted } from "../index.ts";

function main(): number {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { out: { type: "string" }, check: { type: "boolean", default: false } },
  });
  const input = positionals[0];
  if (input === undefined) { process.stderr.write("usage: edg-compile <graph.edg.json> [--out DIR] [--check]\n"); return 2; }
  const specText = readFileSync(resolve(input), "utf8");
  try {
    if (values.check) {
      const proof = checkSpec(specText);
      process.stdout.write(`edg-compile PROVEN ${proof.spec}: ${proof.cells.plan} plan cells\n`);
      return 0;
    }
    const compiled = compile(specText);
    const out = resolve(values.out ?? "edg-out");
    mkdirSync(out, { recursive: true });
    for (const [name, body] of compiled.files) writeFileSync(join(out, name), body);
    const read = (name: string): string => readFileSync(join(out, name), "utf8");
    const proof = verifyEmitted(specText, { schemaSql: read("schema.sql"), policySql: read("policies.sql"), handlerSource: read("handler.ts") });
    if (!proof.ok) {
      process.stderr.write(`edg-compile REFUSED read-back of ${out}\n  ${proof.violations.map(formatCounterexample).join("\n  ")}\n`);
      return 1;
    }
    process.stdout.write(`edg-compile PROVEN ${proof.spec}: ${compiled.proof.cells.plan} plan + ${proof.cells.artifact} artifact cells -> ${out}\n`);
    return 0;
  } catch (e) {
    if (e instanceof EdgRefusal) { process.stderr.write(`${e.message}\n`); return 1; }
    throw e;
  }
}

process.exitCode = main();
