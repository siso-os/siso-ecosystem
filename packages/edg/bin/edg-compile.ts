#!/usr/bin/env node
// edg-compile <graph.edg.json> [--out DIR] [--check | --all [--previous FILE]]
//   --check   static lattice proof only (no files)
//   default   compile, write schema.sql / policies.sql / handler.ts / proof.json, then re-verify from disk
// Exit 0 = proven; 1 = refused (counterexamples on stderr); 2 = usage.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { checkSpec, compile, EdgRefusal, EdgSpecError, emitAll, formatCounterexample, verifyEmitted } from "../index.ts";

function main(): number {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { all: { type: "boolean" }, previous: { type: "string" }, out: { type: "string" }, check: { type: "boolean", default: false } },
  });
  const input = positionals[0];
  if (input === undefined || positionals.length !== 1 || (values.check && values.all) || (values.previous !== undefined && !values.all)) {
    process.stderr.write("usage: edg-compile <graph.edg.json> [--out DIR] [--check | --all [--previous FILE]]\n");
    return 2;
  }
  const specText = readFileSync(resolve(input), "utf8");
  try {
    if (values.check) {
      const proof = checkSpec(specText);
      process.stdout.write(`edg-compile PROVEN ${proof.spec}: ${proof.cells.plan} plan cells\n`);
      return 0;
    }
    const out = resolve(values.out ?? "edg-out");
    const door = (name: string) => "./" + relative(out, resolve(import.meta.dirname, "../..", name, "index.ts")).split(sep).join("/");
    const compiled = values.all ? undefined : compile(specText);
    const files = compiled?.files ?? emitAll(specText, {
      imports: { db: door("db"), dst: door("dst") },
      ...(values.previous === undefined ? {} : { prev: { spec: readFileSync(resolve(values.previous), "utf8") } }),
    });
    mkdirSync(out, { recursive: true });
    for (const [name, body] of files) writeFileSync(join(out, name), body);
    const read = (name: string): string => readFileSync(join(out, name), "utf8");
    const proof = verifyEmitted(specText, { schemaSql: read("schema.sql"), policySql: read("policies.sql"), handlerSource: read("handler.ts") });
    if (!proof.ok) {
      process.stderr.write(`edg-compile REFUSED read-back of ${out}\n  ${proof.violations.map(formatCounterexample).join("\n  ")}\n`);
      return 1;
    }
    const plan = compiled ? `${compiled.proof.cells.plan} plan + ` : "";
    process.stdout.write(`edg-compile PROVEN ${proof.spec}: ${plan}${proof.cells.artifact} artifact cells -> ${out}\n`);
    return 0;
  } catch (e) {
    if (e instanceof EdgRefusal || e instanceof EdgSpecError) { process.stderr.write(`${e.message}\n`); return 1; }
    throw e;
  }
}

process.exitCode = main();
