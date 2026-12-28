#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { check } from "./check.ts";

const usage = "usage: siso-ui-check [path] [--json] [--siso-brand]";
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "siso-brand": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (positionals.length > 1) throw new Error(usage);
  if (values.help) console.log(usage);
  else process.exitCode = check(resolve(positionals[0] ?? "."), values.json === true, values["siso-brand"] === true);
} catch (error) {
  console.error(`siso-ui-check: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
