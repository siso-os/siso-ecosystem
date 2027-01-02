#!/usr/bin/env node
// siso-proof-tier: checks an innovation ledger read-only against the repo it lives in (../proof-tier-gate.ts), so a row whose
// green test is a unit or loopback test never passes for a live proof.
//   siso proof-tier --ledger FILE [--repo DIR] [--require ID]... [--require-live ID]... [--status S]... [--owed-max N] [--owed N] [--json]
// --ledger is relative to --repo (default .). --owed-max is the ratchet on the ledger's owedCeiling (default 0); --owed is today's
// open debt count. Exit 0 green, 1 on any hard finding, 2 bad usage.
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseJson } from '../../contract/contract.api.ts';
import { checkProofLedgerAt, proofRows, proofTierLines } from '../proof-tier-gate.ts';
import type { ProofLedgerPolicy, ProofRow } from '../proof-tier-gate.ts';
import { formatReport } from '../types.ts';

const USAGE = 'usage: siso proof-tier --ledger FILE [--repo DIR] [--require ID]... [--require-live ID]... [--status S]... '
  + '[--owed-max N] [--owed N] [--json]\n';

/** A whole number from 0, or null when the flag is absent; throws on anything else. */
function count(flag: string, v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n)) throw new Error(`${flag} must be a whole number from 0, got ${v}`);
  return n;
}

export function main(argv: readonly string[], write: (text: string) => void = (t) => { process.stdout.write(t); }): number {
  try {
    return run(argv, write);
  } catch (e) { // bad flags, a missing --repo: usage, never a verdict
    write(`siso-proof-tier: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
}

function run(argv: readonly string[], write: (text: string) => void): number {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: 'string' }, ledger: { type: 'string' }, require: { type: 'string', multiple: true },
      'require-live': { type: 'string', multiple: true }, status: { type: 'string', multiple: true },
      'owed-max': { type: 'string' }, owed: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help === true) { write(USAGE); return 0; }
  if (values.ledger === undefined) { write(USAGE); return 2; }
  const owedMax = count('--owed-max', values['owed-max']), owed = count('--owed', values.owed);
  const policy: ProofLedgerPolicy = {
    ...(values.status === undefined ? {} : { statuses: values.status }),
    required: values.require ?? [],
    requireLive: values['require-live'] ?? [],
    ...(owedMax === null ? {} : { owedCeilingMax: owedMax }),
    ...(owed === null ? {} : { owedCount: owed }),
  };
  const repo = resolve(values.repo ?? '.'), report = checkProofLedgerAt(repo, values.ledger, policy);
  let rows: ProofRow[];
  try { rows = proofRows(parseJson(readFileSync(join(repo, values.ledger), 'utf8'))); } catch { rows = []; } // unreadable: the report says why
  if (values.json === true) write(`${JSON.stringify({ ...report, rows }, null, 2)}\n`);
  else write(`${[formatReport(report), ...(rows.length > 0 ? proofTierLines(rows) : [])].join('\n')}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
