#!/usr/bin/env node
// siso-new <client> --pack <industry> [--out-dir DIR] [--overlay FILE] [--daily-cap-cents N] [--monthly-cap-cents N]
//          [--packs-dir DIR] [--receipt FILE]
// Births a client repo from a PACK_CONTRACT=2 pack (start new industries from universal-starter) and proves it on commit #1.
// Exit 0 = born and verified (receipt JSON on stdout); 1 = refused (every reason on stderr); 2 = usage.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const PACK_ENTRY = join(import.meta.dirname, "../packs/business-starter/packs/index.ts");
const DEFAULT_PACKS_DIR = join(import.meta.dirname, "../packs/business-starter/packs/industries");
const USAGE = "usage: siso-new <client> --pack <universal-starter|cafe-ops|clinic-ops|...> [--out-dir DIR] [--overlay FILE]"
  + " [--daily-cap-cents N] [--monthly-cap-cents N]\n";
const cents = (s: string): number | string => (/^\d+$/.test(s) ? Number(s) : s);

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        pack: { type: "string" },
        "packs-dir": { type: "string" },
        "out-dir": { type: "string" },
        overlay: { type: "string" },
        "daily-cap-cents": { type: "string", default: "500" },
        "monthly-cap-cents": { type: "string", default: "10000" },
        receipt: { type: "string" },
      },
    });
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const client = parsed.positionals[0];
  const pack = parsed.values.pack;
  if (client === undefined || pack === undefined || !/^[a-z][a-z0-9-]{1,31}$/.test(pack)) { process.stderr.write(USAGE); return 2; }
  if (!existsSync(PACK_ENTRY)) {
    process.stderr.write(
      "siso-new: packs/business-starter is not present in this checkout"
        + " (the kit runtime tarball excludes packs/; run from a full siso-ecosystem checkout)\n",
    );
    return 2;
  }
  const packsDir = resolve(parsed.values["packs-dir"] ?? DEFAULT_PACKS_DIR);
  if (!existsSync(packsDir)) {
    process.stderr.write(`siso-new: packs directory not found: ${packsDir}\n`);
    return 2;
  }
  const { BirthRefusal, birthClient } = await import("../packs/business-starter/packs/index.ts");
  let overlay: unknown;
  if (parsed.values.overlay !== undefined) {
    const v: unknown = JSON.parse(readFileSync(resolve(parsed.values.overlay), "utf8"));
    overlay = v;
  }
  const epoch = process.env["SOURCE_DATE_EPOCH"];
  try {
    const receipt = birthClient({
      client,
      packDir: join(packsDir, pack),
      outDir: resolve(parsed.values["out-dir"] ?? client),
      overlay,
      dailyCapCents: cents(parsed.values["daily-cap-cents"]),
      monthlyCapCents: cents(parsed.values["monthly-cap-cents"]),
      ...(epoch !== undefined && /^\d+$/.test(epoch) ? { commitDate: `@${epoch} +0000` } : {}),
      clock: () => performance.now(),
    });
    const body = `${JSON.stringify(receipt, null, 2)}\n`;
    if (parsed.values.receipt !== undefined) writeFileSync(resolve(parsed.values.receipt), body);
    process.stdout.write(body);
    return 0;
  } catch (e) {
    if (e instanceof BirthRefusal) { process.stderr.write(`${e.message}\n`); return 1; }
    throw e;
  }
}

process.exitCode = await main();
