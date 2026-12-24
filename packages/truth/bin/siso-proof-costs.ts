#!/usr/bin/env node
// siso-proof-costs: writes packages/truth/proof-costs.json, by which the shares of `proofs` are cut, from the receipts of whole landings.
//   gh run download <id of a merge queue run> -p 'feature-receipts-*' -D runs/<id>     (three of them, or more)
//   npm run proof-costs -- runs/<id> ..
// Each folder is one landing. Exit 1: a landing lacks a feature of the map, so its shares were not all there. Exit 2: usage.
import { readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseFeatureMap, parseReceipt, readJsonFile } from '../../contract/contract.api.ts';
import { costsOf, PROOF_COSTS, proveCosts } from '../lib/prove-cost.ts';

const { values, positionals: folders } = parseArgs({ allowPositionals: true, options: { repo: { type: 'string', default: '.' } } });
const repo = resolve(values.repo);
if (folders.length === 0) {
  console.error('usage: siso-proof-costs [--repo DIR] FOLDER ..   (each: the feature receipts of one landing)');
  process.exit(2);
}
const map = parseFeatureMap(readJsonFile(join(repo, 'feature-map.json')));
if (!map.ok) throw new Error(map.error);
const ids = map.value.features.map((f) => f.id);
const landings = folders.map((folder) => {
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'));
  return new Map(files.flatMap((f) => {
    const r = parseReceipt(readJsonFile(join(folder, f)));
    return r.ok && r.value.ms !== undefined ? [[r.value.feature, r.value.ms] as const] : [];
  }));
});
const short = landings.flatMap((l, i) => {
  const gone = ids.filter((id) => !l.has(id));
  return gone.length > 0 ? [`${folders[i]}: no receipt for ${gone.join(', ')}`] : [];
});
if (short.length > 0) {
  console.error(short.join('\n'));
  process.exit(1);
}
const costs = costsOf(landings, ids, proveCosts(repo, ids));
writeFileSync(join(repo, PROOF_COSTS), `${JSON.stringify(costs, null, 2)}\n`);
console.log(`${ids.length} features, ${Math.round(Object.values(costs).reduce((a, b) => a + b, 0) / 1000)} s of work, from ${folders.length} landings`);
