#!/usr/bin/env node
// siso-dst-explore: run N sessions from a fresh base seed, shrink failures, write the seeds.json receipt.
//   siso-dst-explore.ts [--runs 2000] [--out seeds.json] [--tree SHA]      replay: SISO_DST_SEED=<base> ...
// --out's directory is created first: on a fresh checkout .siso/receipts does not exist yet.
// Prints the base seed first, so any run can be replayed exactly. Exit 0 = no failure, 1 = failures, 2 = usage.
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_SIM } from '../simulate.ts';
import { explore, freshSeedBase } from '../explore.ts';

let values: { runs?: string; out?: string; tree?: string };
try {
  values = parseArgs({ options: { runs: { type: 'string', default: '2000' }, out: { type: 'string' }, tree: { type: 'string' } } }).values;
} catch (e) {
  console.error(`siso-dst-explore: ${String(e)}`);
  process.exit(2);
}
const runs = Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) { console.error('siso-dst-explore: --runs must be a positive integer'); process.exit(2); }
const base = freshSeedBase();
console.log(`dst: seed base ${base} (replay: SISO_DST_SEED=${base})`);
const receipt = explore(runs, base, DEFAULT_SIM, values.tree ?? null);
if (values.out) {
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(receipt, null, 2)}\n`);
}
console.log(`dst: ${receipt.freshRuns} fresh runs, ${receipt.failures} failures, ${receipt.ops} ops`);
for (const f of receipt.failing) console.log(`FAIL ${f.id}: ${f.shrunk.commands.join(' ; ')} (${f.shrunk.faults})`);
process.exit(receipt.failures === 0 ? 0 : 1);
