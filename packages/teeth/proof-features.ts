#!/usr/bin/env node
// Derive proof.features.json from the registry and only those mutants whose test the verifier runs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson, runsTest, strings, verifierPaths } from '../contract/contract.api.ts';
import type { Feature } from './prove-anti-forge.ts';

export const FEATURES_FILE = 'proof.features.json';

const readJson = (file: string): unknown => parseJson(readFileSync(file, 'utf8'));

/** The witness prover's features, in feature-map order, from feature-map.json and mutants.json under `repo`. */
export function deriveFeatures(repo: string): Feature[] {
  const fm = readJson(join(repo, 'feature-map.json'));
  const mu = readJson(join(repo, 'mutants.json'));
  const features = isRecord(fm) && Array.isArray(fm['features']) ? fm['features'].filter(isRecord) : [];
  const mutants = new Map((isRecord(mu) && Array.isArray(mu['mutants']) ? mu['mutants'].filter(isRecord) : []).map((m) => [String(m['id']), m]));
  return features.map((f) => {
    const verifier = typeof f['verifier'] === 'string' ? f['verifier'] : '';
    const planted = strings(f['planted']).flatMap((id) => {
      const m = mutants.get(id);
      if (!m || !runsTest(verifier, m['test'])) return [];
      if (typeof m['file'] !== 'string' || typeof m['search'] !== 'string' || typeof m['replace'] !== 'string') return [];
      return [{ id, file: m['file'], from: m['search'], to: m['replace'] }];
    });
    const args = verifier.split(/\s+/).filter(Boolean);
    return { id: String(f['id']), paths: verifierPaths(strings(f['paths']), args), verifier: args, planted };
  });
}

export const render = (features: readonly Feature[]): string => `${JSON.stringify({ features }, null, 1)}\n`;

function main(argv: readonly string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: { repo: { type: 'string', default: '.' } } });
  } catch (error) {
    process.stderr.write(`proof-features: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const cmd = parsed.positionals[0];
  if (cmd !== 'write' && cmd !== 'check') { process.stderr.write('usage: proof-features.ts write|check [--repo .]\n'); return 2; }
  const repo = resolve(parsed.values.repo);
  let want: string;
  try { want = render(deriveFeatures(repo)); } catch (error) { process.stderr.write(`proof-features: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
  const file = join(repo, FEATURES_FILE);
  if (cmd === 'write') { writeFileSync(file, want); process.stdout.write(`proof-features: wrote ${FEATURES_FILE}\n`); return 0; }
  const have = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (have === want) { process.stdout.write(`proof-features: ${FEATURES_FILE} matches feature-map.json and mutants.json\n`); return 0; }
  process.stderr.write(`proof-features: ${FEATURES_FILE} ${have === null ? 'is missing' : 'drifted from feature-map.json and mutants.json'}; run: node packages/teeth/proof-features.ts write\n`);
  return 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
