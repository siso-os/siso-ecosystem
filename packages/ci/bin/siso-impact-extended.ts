#!/usr/bin/env node
// Standalone CLI for packages/ci/impact-extended.ts: computes deterministic extended CI test impact.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { planExtendedImpact, type ChangedEntry, type ExtendedImpactInput } from '../impact-extended.ts';

export interface ImpactExtendedCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

function asStringList(v: unknown): readonly string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
}

function asStringMap(v: unknown): Readonly<Record<string, readonly string[]>> | undefined {
  if (!isRecord(v)) return undefined;
  const out: Record<string, readonly string[]> = {};
  for (const [k, val] of Object.entries(v)) {
    const list = asStringList(val);
    if (list !== null) out[k] = list;
  }
  return out;
}

function parseInput(raw: unknown): ExtendedImpactInput | null {
  if (!isRecord(raw)) return null;
  const allTests = asStringList(raw['allTests']);
  if (allTests === null || !Array.isArray(raw['changes'])) return null;
  const changes: ChangedEntry[] = [];
  for (const item of raw['changes']) {
    if (!isRecord(item) || typeof item['path'] !== 'string') return null;
    const status = item['status'];
    if (status !== 'added' && status !== 'modified' && status !== 'deleted' && status !== 'renamed') return null;
    const prev = item['previousPath'];
    changes.push(typeof prev === 'string' ? { path: item['path'], status, previousPath: prev } : { path: item['path'], status });
  }
  const reverseDeps = asStringMap(raw['reverseDeps']);
  const previousReverseDeps = asStringMap(raw['previousReverseDeps']);
  const testReferences = asStringMap(raw['testReferences']);
  return {
    changes,
    allTests,
    ...(reverseDeps === undefined ? {} : { reverseDeps }),
    ...(previousReverseDeps === undefined ? {} : { previousReverseDeps }),
    ...(testReferences === undefined ? {} : { testReferences }),
  };
}

export function runImpactExtendedCli(argv: readonly string[], io: ImpactExtendedCliIo): 0 | 2 {
  let values: { input?: string; json: boolean };
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        input: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (values.input === undefined) {
    io.err('usage: siso-impact-extended --input <impact-input.json> [--json]');
    return 2;
  }
  let parsed: unknown;
  try {
    parsed = parseJson(readFileSync(values.input, 'utf8'));
  } catch (e) {
    io.err(`cannot read ${values.input}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const input = parseInput(parsed);
  if (input === null) {
    io.err('input must contain { changes: [{ path, status }], allTests: [...] }');
    return 2;
  }
  const plan = planExtendedImpact(input);
  if (values.json) {
    io.out(JSON.stringify(plan, null, 2));
  } else {
    for (const testFile of plan.selectedTests) io.out(testFile);
    const s = plan.stats;
    io.out(
      `selected ${s.selectedCount}/${s.totalTests} tests `
      + `(deleted=${s.deletedCount}, nonImport=${s.nonImportCount}, fallback=${String(plan.fallbackFullSuite)})`,
    );
  }
  return 0;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runImpactExtendedCli(process.argv.slice(2), {
    out: (l) => { console.log(l); },
    err: (l) => { console.error(l); },
  });
}
