// Brings UI Hub's looks up to date: node bin/ui-hub-looks.ts [file or address]   (default: UI Hub's public file)
// Every look is compiled before anything is written, so a look nobody could read never lands.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseJson } from "../packages/contract/index.ts";
import { brandFromLook, compileDna, parseLooks } from "../packages/dna/index.ts";

const from = process.argv[2] ?? "https://siso-ui-runs.pages.dev/looks.json";
const text = from.startsWith("https://") ? await (await fetch(from, { signal: AbortSignal.timeout(15_000) })).text() : readFileSync(from, "utf8");
const looks = parseLooks(parseJson(text, from));
for (const l of looks) compileDna(brandFromLook(l));
writeFileSync(fileURLToPath(new URL("../packages/dna/looks.json", import.meta.url)), text.trim() + "\n");
process.stdout.write(`${looks.length} looks, all readable\n`);
