#!/usr/bin/env node
// Standalone CLI for OS #5 data resilience: failover drills, data-quality contracts, and offline-sync laws.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseStrictJson } from '../../contract/contract.api.ts';
import {
  evaluateDataQualityContract,
  parseDataQualityContract,
  parseDataQualityDataset,
} from '../data-quality-contracts.ts';
import {
  evaluateFailoverDrill,
  parseFailoverDrillInput,
  type FailoverPolicy,
} from '../replication-failover.ts';
import {
  evaluateOfflineSyncTrace,
  parseOfflineSyncTraceInput,
  type OfflineSyncPolicy,
} from '../sync-offline-gate.ts';

export interface DataResilienceCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = [
  'usage:',
  '  siso-data-resilience failover --input <drill.json> [--max-rpo N] [--max-rto N] [--max-drill-age-days N] [--json]',
  '  siso-data-resilience quality --input <bundle-or-dataset.json> [--contract <contract.json>] [--json]',
  '  siso-data-resilience sync --input <trace.json> [--max-retries N] [--max-queue-depth N] [--max-backoff-ms N] [--json]',
].join('\n');

function readJsonArg(path: string, io: DataResilienceCliIo): { ok: true; value: unknown } | { ok: false } {
  try {
    const parsed = parseStrictJson(readFileSync(path, 'utf8'));
    if (!parsed.ok) {
      io.err(`cannot parse ${path}: ${parsed.error}`);
      return { ok: false };
    }
    return { ok: true, value: parsed.value };
  } catch (e) {
    io.err(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false };
  }
}

function parseOptionalNumber(raw: string | undefined, name: string, io: DataResilienceCliIo): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    io.err(`${name} must be a non-negative finite number`);
    return { ok: false };
  }
  return { ok: true, value: n };
}

function runFailoverSubcommand(args: readonly string[], io: DataResilienceCliIo): 0 | 1 | 2 {
  let values: {
    input?: string;
    'max-rpo'?: string;
    'max-rto'?: string;
    'max-drill-age-days'?: string;
    'max-restore-seconds'?: string;
    json: boolean;
  };
  try {
    values = parseArgs({
      args: [...args],
      options: {
        input: { type: 'string' },
        'max-rpo': { type: 'string' },
        'max-rto': { type: 'string' },
        'max-drill-age-days': { type: 'string' },
        'max-restore-seconds': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (values.input === undefined) {
    io.err(USAGE);
    return 2;
  }
  const maxRpo = parseOptionalNumber(values['max-rpo'], '--max-rpo', io);
  const maxRto = parseOptionalNumber(values['max-rto'], '--max-rto', io);
  const maxAge = parseOptionalNumber(values['max-drill-age-days'], '--max-drill-age-days', io);
  const maxRestore = parseOptionalNumber(values['max-restore-seconds'], '--max-restore-seconds', io);
  if (!maxRpo.ok || !maxRto.ok || !maxAge.ok || !maxRestore.ok) return 2;

  const loaded = readJsonArg(values.input, io);
  if (!loaded.ok) return 2;
  const parsed = parseFailoverDrillInput(loaded.value);
  if (!parsed.ok) {
    io.err(`invalid failover drill input: ${parsed.error}`);
    return 2;
  }
  const policy: FailoverPolicy = {
    ...(maxRpo.value !== undefined ? { maxRpoSeconds: maxRpo.value } : {}),
    ...(maxRto.value !== undefined ? { maxRtoSeconds: maxRto.value } : {}),
    ...(maxAge.value !== undefined ? { maxDrillAgeDays: maxAge.value } : {}),
    ...(maxRestore.value !== undefined ? { maxRestoreSeconds: maxRestore.value } : {}),
  };
  const report = evaluateFailoverDrill(parsed.value, policy);
  if (values.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    for (const v of report.violations) io.out(`${v.severity.toUpperCase().padEnd(8)} ${v.code}  ${v.message}`);
    io.out(`${report.ok ? 'PASS' : 'FAIL'}: cluster=${report.clusterId} (${report.engine}) violations=${report.violations.length}`);
  }
  return report.ok ? 0 : 1;
}

function runQualitySubcommand(args: readonly string[], io: DataResilienceCliIo): 0 | 1 | 2 {
  let values: { input?: string; contract?: string; json: boolean };
  try {
    values = parseArgs({
      args: [...args],
      options: {
        input: { type: 'string' },
        contract: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (values.input === undefined) {
    io.err(USAGE);
    return 2;
  }
  const loadedInput = readJsonArg(values.input, io);
  if (!loadedInput.ok) return 2;

  let rawContract: unknown;
  let rawDataset: unknown;
  if (values.contract !== undefined) {
    const loadedContract = readJsonArg(values.contract, io);
    if (!loadedContract.ok) return 2;
    rawContract = loadedContract.value;
    rawDataset = loadedInput.value;
  } else if (isRecord(loadedInput.value) && 'contract' in loadedInput.value && 'dataset' in loadedInput.value) {
    rawContract = loadedInput.value['contract'];
    rawDataset = loadedInput.value['dataset'];
  } else {
    io.err('quality requires either --contract <file.json> or a bundle JSON with { contract, dataset }');
    return 2;
  }

  const parsedContract = parseDataQualityContract(rawContract);
  if (!parsedContract.ok) {
    io.err(`invalid data-quality contract: ${parsedContract.error}`);
    return 2;
  }
  const parsedDataset = parseDataQualityDataset(rawDataset);
  if (!parsedDataset.ok) {
    io.err(`invalid data-quality dataset: ${parsedDataset.error}`);
    return 2;
  }

  const report = evaluateDataQualityContract(parsedContract.value, parsedDataset.value);
  if (values.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    for (const v of report.violations) io.out(`${v.severity.toUpperCase().padEnd(8)} ${v.code}  ${v.message}`);
    io.out(`${report.ok ? 'PASS' : 'FAIL'}: table=${report.table} rows=${report.rowsEvaluated} violations=${report.violations.length}`);
  }
  return report.ok ? 0 : 1;
}

function runSyncSubcommand(args: readonly string[], io: DataResilienceCliIo): 0 | 1 | 2 {
  let values: {
    input?: string;
    'max-retries'?: string;
    'max-queue-depth'?: string;
    'max-backoff-ms'?: string;
    json: boolean;
  };
  try {
    values = parseArgs({
      args: [...args],
      options: {
        input: { type: 'string' },
        'max-retries': { type: 'string' },
        'max-queue-depth': { type: 'string' },
        'max-backoff-ms': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (values.input === undefined) {
    io.err(USAGE);
    return 2;
  }
  const maxRetries = parseOptionalNumber(values['max-retries'], '--max-retries', io);
  const maxQueueDepth = parseOptionalNumber(values['max-queue-depth'], '--max-queue-depth', io);
  const maxBackoffMs = parseOptionalNumber(values['max-backoff-ms'], '--max-backoff-ms', io);
  if (!maxRetries.ok || !maxQueueDepth.ok || !maxBackoffMs.ok) return 2;

  const loaded = readJsonArg(values.input, io);
  if (!loaded.ok) return 2;
  const parsed = parseOfflineSyncTraceInput(loaded.value);
  if (!parsed.ok) {
    io.err(`invalid offline sync trace input: ${parsed.error}`);
    return 2;
  }
  const policy: OfflineSyncPolicy = {
    ...(maxRetries.value !== undefined ? { maxRetriesPerEntry: maxRetries.value } : {}),
    ...(maxQueueDepth.value !== undefined ? { maxPendingQueueDepth: maxQueueDepth.value } : {}),
    ...(maxBackoffMs.value !== undefined ? { maxBackoffMs: maxBackoffMs.value } : {}),
  };
  const report = evaluateOfflineSyncTrace(parsed.value, policy);
  if (values.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    for (const v of report.violations) io.out(`${v.severity.toUpperCase().padEnd(8)} ${v.code}  ${v.message}`);
    io.out(`${report.ok ? 'PASS' : 'FAIL'}: sync=${report.syncId} mutations=${report.metrics.mutationsEvaluated} violations=${report.violations.length}`);
  }
  return report.ok ? 0 : 1;
}

export function runDataResilienceCli(argv: readonly string[], io: DataResilienceCliIo): 0 | 1 | 2 {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'failover') return runFailoverSubcommand(rest, io);
  if (subcommand === 'quality') return runQualitySubcommand(rest, io);
  if (subcommand === 'sync') return runSyncSubcommand(rest, io);
  io.err(USAGE);
  return 2;
}

if (
  process.argv[1] !== undefined
  && existsSync(process.argv[1])
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  process.exitCode = runDataResilienceCli(process.argv.slice(2), {
    out: (line) => { console.log(line); },
    err: (line) => { console.error(line); },
  });
}
