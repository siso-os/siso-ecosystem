#!/usr/bin/env node
// siso-evolve: CLI entry for packages/radar/evolve k-monotone deflation gate (eval / select).
// Exit: 0 admitted/help, 1 rejected/none admitted, 2 usage or invalid JSON.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../../../contract/contract.api.ts';
import { evaluateEvolutionCandidate, selectBestCandidate } from '../index.ts';
import type { EvalMetrics } from '../index.ts';

const USAGE = 'usage: siso evolve <eval <baseline.json> <candidate.json> | select <baseline.json> <candidates.json>>\n';

function parseMetrics(raw: unknown, label: string): EvalMetrics {
  if (!isRecord(raw)) throw new TypeError(`${label}: expected JSON object`);
  const id = raw['id'];
  const passRate = raw['passRate'];
  const mutantKills = raw['mutantKills'];
  const lines = raw['lines'];
  const latencyMs = raw['latencyMs'];
  if (
    typeof id !== 'string' || id === ''
    || typeof passRate !== 'number' || !Number.isFinite(passRate)
    || typeof mutantKills !== 'number' || !Number.isFinite(mutantKills)
    || typeof lines !== 'number' || !Number.isFinite(lines)
    || typeof latencyMs !== 'number' || !Number.isFinite(latencyMs)
  ) {
    throw new TypeError(`${label}: expected { id, passRate, mutantKills, lines, latencyMs }`);
  }
  return { id, passRate, mutantKills, lines, latencyMs };
}

function readJsonArg(path: string, label: string): unknown {
  if (!existsSync(path)) throw new TypeError(`${label}: file not found: ${path}`);
  return parseJson(readFileSync(path, 'utf8'));
}

export function main(argv: readonly string[]): number {
  const [sub, basePath, secondPath] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(USAGE);
    return sub ? 0 : 2;
  }
  try {
    if (sub === 'eval' && basePath && secondPath) {
      const base = parseMetrics(readJsonArg(basePath, 'baseline'), 'baseline');
      const cand = parseMetrics(readJsonArg(secondPath, 'candidate'), 'candidate');
      const decision = evaluateEvolutionCandidate(base, cand);
      process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
      return decision.admitted ? 0 : 1;
    }
    if (sub === 'select' && basePath && secondPath) {
      const base = parseMetrics(readJsonArg(basePath, 'baseline'), 'baseline');
      const rawList = readJsonArg(secondPath, 'candidates');
      if (!Array.isArray(rawList)) throw new TypeError('candidates: expected JSON array');
      const candidates = rawList.map((item, i) => parseMetrics(item, `candidates[${i}]`));
      const best = selectBestCandidate(base, candidates);
      process.stdout.write(`${JSON.stringify({ schema: 'siso.evolve-select/1', admitted: best !== null, best }, null, 2)}\n`);
      return best !== null ? 0 : 1;
    }
  } catch (err) {
    process.stderr.write(`siso evolve: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  process.stderr.write(USAGE);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
