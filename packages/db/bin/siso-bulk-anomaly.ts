#!/usr/bin/env node
// Standalone CLI for packages/db/bulk-anomaly-check.ts: inspects JSON row batches for bulk-load anomalies.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { detectBulkAnomalies, type BulkRow } from '../bulk-anomaly-check.ts';

export interface BulkAnomalyCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

function parseRows(raw: unknown): readonly BulkRow[] | null {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw['rows']) ? raw['rows'] : null;
  if (list === null) return null;
  const rows: BulkRow[] = [];
  for (const item of list) {
    if (!isRecord(item)) return null;
    const ts = item['timestamp'];
    if (typeof ts !== 'string' && typeof ts !== 'number') return null;
    const row: {
      id?: string | number | bigint;
      timestamp: string | number;
      fingerprint?: string;
      payload?: Readonly<Record<string, unknown>>;
      source?: string;
    } = { timestamp: ts };
    if (typeof item['id'] === 'string' || typeof item['id'] === 'number') row.id = item['id'];
    if (typeof item['fingerprint'] === 'string') row.fingerprint = item['fingerprint'];
    if (isRecord(item['payload'])) row.payload = item['payload'];
    if (typeof item['source'] === 'string') row.source = item['source'];
    rows.push(row);
  }
  return rows;
}

export function runBulkAnomalyCli(argv: readonly string[], io: BulkAnomalyCliIo): 0 | 1 | 2 {
  let values: { input?: string; 'cluster-threshold': string; 'jump-min': string; 'burst-threshold': string; json: boolean };
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        input: { type: 'string' },
        'cluster-threshold': { type: 'string', default: '5' },
        'jump-min': { type: 'string', default: '1000' },
        'burst-threshold': { type: 'string', default: '3' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (values.input === undefined) {
    io.err('usage: siso-bulk-anomaly --input <rows.json> [--cluster-threshold N] [--jump-min N] [--burst-threshold N] [--json]');
    return 2;
  }
  let parsed: unknown;
  try {
    parsed = parseJson(readFileSync(values.input, 'utf8'));
  } catch (e) {
    io.err(`cannot read ${values.input}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const rows = parseRows(parsed);
  if (rows === null) {
    io.err('input must be a JSON array (or { rows: [...] }) of objects with a timestamp field');
    return 2;
  }
  const report = detectBulkAnomalies(rows, {
    identicalTimestampThreshold: Number(values['cluster-threshold']),
    monotonicJumpMinDelta: Number(values['jump-min']),
    duplicateBurstThreshold: Number(values['burst-threshold']),
  });
  if (values.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    for (const f of report.findings) io.out(`${f.severity.toUpperCase().padEnd(8)} ${f.kind}  ${f.detail}`);
    io.out(`${report.ok ? 'PASS' : 'FAIL'}: ${report.rowsScanned} rows scanned, ${report.findings.length} anomaly finding(s)`);
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runBulkAnomalyCli(process.argv.slice(2), {
    out: (l) => { console.log(l); },
    err: (l) => { console.error(l); },
  });
}
