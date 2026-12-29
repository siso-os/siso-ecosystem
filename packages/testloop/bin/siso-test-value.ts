#!/usr/bin/env node
// Standalone CLI for packages/testloop/test-value.ts: ranks tests and flags strictly redundant zero-unique-value tests.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { rankAndPruneTests, type TestValueRecord } from '../test-value.ts';

export interface TestValueCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

function asStringList(v: unknown): readonly string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined;
}

function parseRecords(raw: unknown): readonly TestValueRecord[] | null {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw['tests']) ? raw['tests'] : null;
  if (list === null) return null;
  const out: TestValueRecord[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item['test'] !== 'string') return null;
    const coveredLines = asStringList(item['coveredLines']);
    if (coveredLines === undefined) return null;
    const coveredBranches = asStringList(item['coveredBranches']);
    const caughtFaults = asStringList(item['caughtFaults']);
    const faultCatchCount = typeof item['faultCatchCount'] === 'number' ? item['faultCatchCount'] : undefined;
    const durationMs = typeof item['durationMs'] === 'number' ? item['durationMs'] : undefined;
    const pinned = typeof item['pinned'] === 'boolean' ? item['pinned'] : undefined;
    out.push({
      test: item['test'],
      coveredLines,
      ...(coveredBranches === undefined ? {} : { coveredBranches }),
      ...(caughtFaults === undefined ? {} : { caughtFaults }),
      ...(faultCatchCount === undefined ? {} : { faultCatchCount }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(pinned === undefined ? {} : { pinned }),
    });
  }
  return out;
}

export function runTestValueCli(argv: readonly string[], io: TestValueCliIo): 0 | 2 {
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
    io.err('usage: siso-test-value --input <coverage-faults.json> [--json]');
    return 2;
  }
  let parsed: unknown;
  try {
    parsed = parseJson(readFileSync(values.input, 'utf8'));
  } catch (e) {
    io.err(`cannot read ${values.input}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const records = parseRecords(parsed);
  if (records === null) {
    io.err('input must be a JSON array (or { tests: [...] }) of { test, coveredLines, ... } records');
    return 2;
  }
  const report = rankAndPruneTests(records);
  if (values.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    for (const row of report.ranked) {
      io.out(`#${String(row.rank).padStart(2)} ${row.status.padEnd(9)} score=${String(row.totalScore).padStart(6)}  ${row.test}  ${row.reason}`);
    }
    io.out(`kept=${report.keptTests.length} redundant=${report.redundantTests.length} savedMs=${report.estimatedSavedMs}`);
  }
  return 0;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runTestValueCli(process.argv.slice(2), {
    out: (l) => { console.log(l); },
    err: (l) => { console.error(l); },
  });
}
