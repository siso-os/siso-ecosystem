#!/usr/bin/env node
// siso-proof-costs: writes packages/truth/proof-costs.json, by which the shares of `proofs` are cut: the processor time of proving each feature
// by itself. Not seconds by the clock: a test that waits leaves its core to others, and on a crowded machine every clock runs long.
//   siso-proof-costs.ts [--repo DIR] [FEATURE ..]     all of them (about ten minutes on four cores), or only those named, and prints the table
// Linux only, where a process can read what its children used. Exit 1: a feature was not proven, so the table stays as it was. Exit 2: usage.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseFeatureMap, readJsonFile } from '../../contract/contract.api.ts';
import { childMs, costsOf, PROOF_COSTS, proveCosts } from '../lib/prove-cost.ts';

const STAT = '/proc/self/stat', used = (): number => childMs(readFileSync(STAT, 'utf8'));
const { values, positionals } = parseArgs({ allowPositionals: true, options: { repo: { type: 'string', default: '.' } } });
const repo = resolve(values.repo), map = parseFeatureMap(readJsonFile(join(repo, 'feature-map.json')));
if (!map.ok) throw new Error(map.error);
const ids: string[] = map.value.features.map((f) => f.id), unknown = positionals.filter((id) => !ids.includes(id));
if (unknown.length > 0 || !existsSync(STAT)) {
  console.error(`siso-proof-costs: ${unknown.length > 0 ? `no such feature: ${unknown.join(', ')}` : 'needs Linux: box-run-here -- npm run proof-costs'}`);
  process.exit(2);
}
const paid = new Map<string, number>();
for (const id of positionals.length > 0 ? positionals : ids) {
  const before = used();
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'siso-prove.ts'), '--repo', repo, '--check-names', 'HEAD', '--jobs', '4', '--only', id],
    { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) {
    console.error(`${r.stdout}${r.stderr}siso-proof-costs: ${id} was not proven`);
    process.exit(1);
  }
  paid.set(id, used() - before);
}
const body = `${JSON.stringify(costsOf(paid, ids, proveCosts(repo, ids)), null, 2)}\n`;
writeFileSync(join(repo, PROOF_COSTS), body);
console.log(body);
