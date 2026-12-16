// Runs every seed and writes a byte-stable receipt (keys sorted).
import { realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SEEDS, runSeeds } from '../index.ts';

function sortKeys(v: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : 1)));
}

if (realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  writeFileSync(process.argv[2] ?? 'dst-receipt.json', `${JSON.stringify(sortKeys({ seeds: SEEDS, ...runSeeds(SEEDS) }))}\n`);
}
