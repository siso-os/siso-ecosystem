#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseJson } from "../packages/contract/index.ts";
import { extractDna } from "../packages/dna/index.ts";

const file = process.argv[2];
if (!file) throw new Error("Usage: node bin/ui-dna-extract.ts samples.json > .out/brand.json");
const { brand } = extractDna(parseJson(readFileSync(file, "utf8"), file));
process.stdout.write(JSON.stringify(brand, null, 2) + "\n");
